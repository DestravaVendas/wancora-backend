import { upsertContactsBulk, normalizeJid } from '../../crm/sync.js';
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// Evita múltiplas hidratações simultâneas na mesma sessão
const activeHydrations = new Set();

/**
 * Processa as atualizações e sincronização de grupos e comunidades em BULK (lotes de 100).
 * Grava nome oficial (subject) em `name` e `push_name`, além de `is_community` e `parent_jid`.
 */
export const handleGroupsUpsert = async (groups, companyId) => {
    if (!groups || groups.length === 0 || !companyId) return;

    const now = new Date();
    const rows = [];
    for (const group of groups) {
        if (!group?.id) continue;
        const jid = normalizeJid(group.id);
        if (!jid) continue;

        const name = group.subject ? String(group.subject).trim() : null;
        const row = {
            company_id: companyId,
            jid,
            is_ignored: false,
            updated_at: now
        };
        if (name) {
            row.name = name;
            row.push_name = name;
        }
        if (group.isCommunity !== undefined) {
            row.is_community = Boolean(group.isCommunity);
        }
        if (group.linkedParent !== undefined) {
            row.parent_jid = group.linkedParent ? normalizeJid(group.linkedParent) : null;
        }
        rows.push(row);
    }

    const CHUNK_SIZE = 100;
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
        await upsertContactsBulk(rows.slice(i, i + CHUNK_SIZE));
    }
};

/**
 * Hidrata fotos de perfil de grupos/comunidades com pool de concorrência controlada (4 paralelos).
 * Se `blockingLimit > 0`, aguarda os primeiros `blockingLimit` grupos (priorizando comunidades)
 * antes de retornar, continuando o restante em background leve.
 */
export const hydrateGroupProfilePics = async (sock, groups, companyId, sessionId, options = {}) => {
    if (!sock || !groups || groups.length === 0 || !companyId) return;
    const { blockingLimit = 60, onProgress = null } = options;
    const lockKey = `${companyId}:${sessionId || 'default'}`;
    if (activeHydrations.has(lockKey)) return;

    activeHydrations.add(lockKey);

    const fetchAndSaveBatch = async (batch) => {
        let updated = 0;
        await Promise.all(batch.map(async (group) => {
            if (!sock?.ws?.isOpen) return;
            const jid = normalizeJid(group.id);
            try {
                const ppUrl = await Promise.race([
                    sock.profilePictureUrl(jid, 'image'),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 5000))
                ]);
                if (ppUrl) {
                    await supabase
                        .from('contacts')
                        .update({ profile_pic_url: ppUrl, profile_pic_updated_at: new Date() })
                        .eq('company_id', companyId)
                        .eq('jid', jid);
                    updated++;
                }
            } catch {
                // Ignora silenciosamente grupos sem foto (401/404/item-not-found) ou timeout
            }
        }));
        return updated;
    };

    try {
        const jids = groups.filter(g => g?.id).map(g => normalizeJid(g.id));
        if (jids.length === 0) {
            activeHydrations.delete(lockKey);
            return;
        }

        // Consulta quais grupos já possuem foto recente (< 24h) para pular
        const { data: existing } = await supabase
            .from('contacts')
            .select('jid, profile_pic_url, profile_pic_updated_at')
            .eq('company_id', companyId)
            .in('jid', jids);

        const now = Date.now();
        const freshThreshold = 24 * 60 * 60 * 1000;
        const freshSet = new Set(
            (existing || [])
                .filter(c => c.profile_pic_url && c.profile_pic_updated_at && (now - new Date(c.profile_pic_updated_at).getTime() < freshThreshold))
                .map(c => c.jid)
        );

        // Prioriza comunidades primeiro, depois demais grupos sem foto
        const queue = groups
            .filter(g => g?.id && !freshSet.has(normalizeJid(g.id)))
            .sort((a, b) => (b.isCommunity ? 1 : 0) - (a.isCommunity ? 1 : 0));

        if (queue.length === 0) {
            activeHydrations.delete(lockKey);
            return;
        }

        const CONCURRENCY = 4;
        const immediateQueue = blockingLimit > 0 ? queue.slice(0, blockingLimit) : queue;
        const backgroundQueue = blockingLimit > 0 ? queue.slice(blockingLimit) : [];

        let updatedImmediate = 0;
        for (let i = 0; i < immediateQueue.length; i += CONCURRENCY) {
            if (!sock?.ws?.isOpen) break;
            const batch = immediateQueue.slice(i, i + CONCURRENCY);
            updatedImmediate += await fetchAndSaveBatch(batch);
            if (onProgress) {
                const ratio = Math.min(1, (i + batch.length) / immediateQueue.length);
                onProgress(ratio).catch?.(() => {});
            }
            if (i + CONCURRENCY < immediateQueue.length) {
                await new Promise(r => setTimeout(r, 180));
            }
        }

        if (updatedImmediate > 0) {
            console.log(`🖼️ [GROUPS] ${updatedImmediate}/${immediateQueue.length} fotos de grupos/comunidades carregadas no login (${sessionId || companyId}).`);
        }

        if (backgroundQueue.length > 0 && sock?.ws?.isOpen) {
            // Continua restante em background sem travar o status 'completed' do login
            (async () => {
                let updatedBg = 0;
                try {
                    for (let i = 0; i < backgroundQueue.length; i += CONCURRENCY) {
                        if (!sock?.ws?.isOpen) break;
                        const batch = backgroundQueue.slice(i, i + CONCURRENCY);
                        updatedBg += await fetchAndSaveBatch(batch);
                        await new Promise(r => setTimeout(r, 350));
                    }
                    if (updatedBg > 0) {
                        console.log(`🖼️ [GROUPS BG] +${updatedBg}/${backgroundQueue.length} fotos extras hidratadas para ${sessionId || companyId}.`);
                    }
                } finally {
                    activeHydrations.delete(lockKey);
                }
            })().catch(() => activeHydrations.delete(lockKey));
        } else {
            activeHydrations.delete(lockKey);
        }
    } catch (e) {
        console.warn(`⚠️ [GROUPS] Erro na hidratação de fotos:`, e.message);
        activeHydrations.delete(lockKey);
    }
};
