import { upsertContact, normalizeJid } from '../../crm/sync.js';
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// Evita múltiplas hidratações simultâneas na mesma sessão
const activeHydrations = new Set();

/**
 * Processa as atualizações e sincronização de grupos e comunidades
 * Extrai as flags nativas da Meta (isCommunity, linkedParent) e injeta no Supabase.
 */
export const handleGroupsUpsert = async (groups, companyId) => {
    if (!groups || groups.length === 0) return;

    for (const group of groups) {
        if (!group.id) continue;

        const jid = normalizeJid(group.id);
        const name = group.subject ? String(group.subject).trim() : null;
        
        // Extração protegida para não sobrescrever propriedades em payloads parciais (groups.update)
        const extraData = {
            is_ignored: false
        };
        if (group.isCommunity !== undefined) {
            extraData.is_community = group.isCommunity;
        }
        if (group.linkedParent !== undefined) {
            extraData.parent_jid = group.linkedParent ? normalizeJid(group.linkedParent) : null;
        }

        // Salva/Atualiza o grupo com isFromBook = true para gravar o subject oficial em contacts.name
        await upsertContact(
            jid,
            companyId,
            name,            // incomingName (subject oficial do grupo)
            null,            // profilePicUrl (hidratado em background por hydrateGroupProfilePics)
            true,            // isFromBook = true (subject de grupo É o nome oficial)
            null,            // lid
            false,           // isBusiness
            null,            // verifiedName
            extraData        // Flags de hierarquia (is_community, parent_jid)
        );
    }
};

/**
 * Hidrata fotos de perfil de grupos/comunidades em background de forma gentil (anti-throttling Meta).
 * Prioriza comunidades e grupos sem foto ainda no banco.
 */
export const hydrateGroupProfilePics = async (sock, groups, companyId, sessionId) => {
    if (!sock || !groups || groups.length === 0 || !companyId) return;
    const lockKey = `${companyId}:${sessionId || 'default'}`;
    if (activeHydrations.has(lockKey)) return;

    activeHydrations.add(lockKey);
    try {
        const jids = groups
            .filter(g => g?.id)
            .map(g => normalizeJid(g.id));

        if (jids.length === 0) return;

        // Consulta quais grupos já possuem foto atualizada nas últimas 24h para pular
        const { data: existing } = await supabase
            .from('contacts')
            .select('jid, profile_pic_url, profile_pic_updated_at, is_community')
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

        let updatedCount = 0;
        for (const group of queue) {
            if (!sock?.ws?.isOpen) break; // Interrompe se o socket cair
            const jid = normalizeJid(group.id);
            try {
                const ppUrl = await Promise.race([
                    sock.profilePictureUrl(jid, 'image'),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 6000))
                ]);
                if (ppUrl) {
                    await supabase
                        .from('contacts')
                        .update({ profile_pic_url: ppUrl, profile_pic_updated_at: new Date() })
                        .eq('company_id', companyId)
                        .eq('jid', jid);
                    updatedCount++;
                }
            } catch {
                // Ignora silenciosamente grupos sem foto (401/404/item-not-found) ou timeout
            }
            // Delay suave anti-ban / anti-throttling (350ms–550ms)
            await new Promise(r => setTimeout(r, 350 + Math.floor(Math.random() * 200)));
        }

        if (updatedCount > 0) {
            console.log(`🖼️ [GROUPS] ${updatedCount}/${queue.length} fotos de grupos/comunidades hidratadas para ${sessionId || companyId}.`);
        }
    } catch (e) {
        console.warn(`⚠️ [GROUPS] Erro na hidratação de fotos:`, e.message);
    } finally {
        activeHydrations.delete(lockKey);
    }
};
