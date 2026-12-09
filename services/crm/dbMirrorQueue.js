import { createClient } from '@supabase/supabase-js';
import { upsertMessage, ensureLeadExists, upsertContact } from './sync.js';
import { refreshContactInfo } from '../baileys/handlers/contactHandler.js';
import { mediaPipeline } from '../baileys/pipelines/mediaPipeline.js';
import { dispatchWebhook } from '../integrations/webhook.js';
import { normalizeJid } from '../../utils/wppParsers.js';
import { Logger } from '../../utils/logger.js';
import { sessions } from '../baileys/connection.js';
import { aiStateStore } from '../ai/aiStateStore.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// Controle simples de concorrência em memória (não bloqueia a Pista 1 da IA)
const MAX_CONCURRENT_MIRROR_JOBS = 10;
const MAX_PENDING_MIRROR_JOBS = 1000;
let activeJobs = 0;
const pendingQueue = [];

const runNext = () => {
    while (activeJobs < MAX_CONCURRENT_MIRROR_JOBS && pendingQueue.length > 0) {
        const job = pendingQueue.shift();
        activeJobs++;
        processMirrorJob(job)
            .catch(err => {
                Logger.error('mirror', `[PISTA 2] Erro ao espelhar msg ${job?.msgId}`, { error: err.message }, job?.companyId);
            })
            .finally(() => {
                activeJobs--;
                runNext();
            });
    }
};

/**
 * Enfileira uma mensagem na Pista 2 (Espelho Visual Passivo para o Supabase/Frontend).
 * Totalmente assíncrono (fire-and-forget) — nunca bloqueia nem atrasa a Pista 1 (IA).
 */
export const enqueueMirrorTask = (job) => {
    if (pendingQueue.length >= MAX_PENDING_MIRROR_JOBS) {
        pendingQueue.shift(); // Descarta o mais antigo para proteger RAM em picos extremos
    }
    pendingQueue.push(job);
    setImmediate(runNext);
};

// Cache em memória de grupos já hidratados (com cap máximo para evitar crescimento infinito)
const hydratedGroupsCache = new Map();
const MAX_HYDRATED_GROUPS = 2000;
const GROUP_HYDRATE_TTL_MS = 6 * 60 * 60 * 1000;

// Cache de configuração de webhook por (companyId, sessionId) — TTL 60s (elimina SELECT por mensagem)
const webhookConfigCache = new Map();
const WEBHOOK_CACHE_TTL_MS = 60 * 1000;

const getCachedWebhookConfig = async (companyId, sessionId) => {
    const key = `${companyId}:${sessionId}`;
    const cached = webhookConfigCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
    }
    const { data: instance } = await supabase
        .from('instances')
        .select('webhook_url, webhook_enabled, id')
        .eq('session_id', sessionId)
        .eq('company_id', companyId)
        .maybeSingle();
    const val = instance || null;
    webhookConfigCache.set(key, { value: val, expiresAt: Date.now() + WEBHOOK_CACHE_TTL_MS });
    return val;
};

const ensureGroupMetadataAndPic = async (sock, groupJid, companyId) => {
    if (!sock || !groupJid || !companyId) return;
    const cacheKey = `${companyId}:${groupJid}`;
    const cachedAt = hydratedGroupsCache.get(cacheKey);
    if (cachedAt && (Date.now() - cachedAt) < GROUP_HYDRATE_TTL_MS) return;

    if (hydratedGroupsCache.size >= MAX_HYDRATED_GROUPS) {
        const oldestKey = hydratedGroupsCache.keys().next().value;
        if (oldestKey) hydratedGroupsCache.delete(oldestKey);
    }
    hydratedGroupsCache.set(cacheKey, Date.now());
    try {
        const { data: existing } = await supabase
            .from('contacts')
            .select('name, profile_pic_url')
            .eq('company_id', companyId)
            .eq('jid', groupJid)
            .maybeSingle();

        const needsName = !existing?.name || !existing.name.trim() || existing.name === groupJid;
        const needsPic = !existing?.profile_pic_url;
        if (!needsName && !needsPic) return;

        let subject = existing?.name || null;
        const extraData = { is_ignored: false };

        if (needsName) {
            const meta = await Promise.race([
                sock.groupMetadata(groupJid),
                new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT')), 8000))
            ]).catch(() => null);

            if (meta) {
                if (meta.subject) subject = String(meta.subject).trim();
                if (meta.isCommunity !== undefined) extraData.is_community = meta.isCommunity;
                if (meta.linkedParent !== undefined) {
                    extraData.parent_jid = meta.linkedParent ? normalizeJid(meta.linkedParent) : null;
                }
            }
        }

        let ppUrl = existing?.profile_pic_url || null;
        if (needsPic) {
            ppUrl = await Promise.race([
                sock.profilePictureUrl(groupJid, 'image'),
                new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT')), 6000))
            ]).catch(() => null);
        }

        if (subject || ppUrl || extraData.is_community !== undefined || extraData.parent_jid !== undefined) {
            await upsertContact(groupJid, companyId, subject, ppUrl, true, null, false, null, extraData);
        }
    } catch {
        // Permite tentar novamente mais tarde se falhou por rede
        hydratedGroupsCache.delete(cacheKey);
    }
};

const processMirrorJob = async ({
    msgId,
    unwrapped,
    type,
    isMedia,
    isGroup,
    isRealtime,
    fromMe,
    jid,
    participantJid,
    pushName,
    companyId,
    sessionId,
    baseMessageData,
    options = {},
    pauseLeadInDb = false
}) => {
    const { downloadMedia = true, fetchProfilePic = false, createLead = false } = options;
    const sessionEntry = sessions.get(sessionId);
    const sock = sessionEntry?.sock;

    // 🛡️ [FIX PUSHNAME] Quando fromMe === true, unwrapped.pushName é o nome do PRÓPRIO operador,
    // jamais o nome do destinatário! Nunca sobrescrever push_name/lead do contato com o nome do operador.
    const contactPushName = !fromMe ? pushName : null;

    // 1. Garantia de Contato (Agenda Visual — toda conversa nova entra visível no inbox)
    if (!isGroup) {
        await upsertContact(jid, companyId, contactPushName, null, false, null, false, null, {
            last_message_at: new Date(),
            ...(isRealtime ? { is_ignored: false } : {})
        });
    } else {
        // Garante que o próprio grupo tenha nome real (subject) e foto de perfil hidratados automaticamente!
        if (sock) {
            ensureGroupMetadataAndPic(sock, jid, companyId).catch(() => {});
        }
        if (participantJid && !fromMe && pushName) {
            // Participante de grupo: salva nome/push_name sem sobrescrever last_message_at
            // (em INSERT novo o default do banco já é NULL; em UPDATE preserva conversas privadas ativas!)
            await upsertContact(participantJid, companyId, pushName, null, false, null, false, null, {});
            if (isRealtime && fetchProfilePic && sock) {
                refreshContactInfo(sock, participantJid, companyId, pushName).catch(() => {});
            }
        }
    }

    // 2. Garantia de Lead + Espelho visual de Pausa Humana (quando respondeu no celular)
    let leadId = null;
    if (!isGroup) {
        const myJid = sock ? normalizeJid(sock.user?.id) : null;
        if (isRealtime || createLead) {
            leadId = await ensureLeadExists(jid, companyId, contactPushName, myJid);
            if ((isRealtime || fetchProfilePic) && sock) {
                refreshContactInfo(sock, jid, companyId, contactPushName).catch(() => {});
            }
        }

        if (!leadId && !jid.includes('@lid')) {
            const purePhone = jid.split('@')[0].replace(/\D/g, '');
            const variants = [purePhone];
            if (purePhone.startsWith('55') && purePhone.length === 13 && purePhone[4] === '9') {
                variants.push(purePhone.slice(0, 4) + purePhone.slice(5));
            } else if (purePhone.startsWith('55') && purePhone.length === 12) {
                variants.push(purePhone.slice(0, 4) + '9' + purePhone.slice(4));
            }
            if (purePhone.startsWith('55') && purePhone.length > 10) {
                variants.push(purePhone.substring(2));
            }

            const { data: lead } = await supabase
                .from('leads')
                .select('id')
                .eq('company_id', companyId)
                .in('phone', variants)
                .limit(1)
                .maybeSingle();
            leadId = lead?.id || null;
        }

        if (leadId && pauseLeadInDb) {
            await supabase
                .from('leads')
                .update({ bot_status: 'paused', updated_at: new Date() })
                .eq('id', leadId)
                .eq('company_id', companyId);
        }
    }

    // 3. Upload de Mídia para Storage (Visualização no Frontend)
    let mediaUrl = baseMessageData.media_url || null;
    if (isMedia && !mediaUrl) {
        mediaUrl = await mediaPipeline.processMedia(msgId, unwrapped, type, companyId, isRealtime, downloadMedia, sock);
    }

    // Aproveita transcrição já gerada no Redis pela Pista 1 (se existir)
    let transcription = baseMessageData.transcription || null;
    if (!transcription && (type === 'audioMessage' || type === 'pttMessage')) {
        transcription = await aiStateStore.getTranscript(msgId);
    }

    const messageData = {
        ...baseMessageData,
        lead_id: leadId,
        media_url: mediaUrl,
        ...(transcription ? { transcription } : {})
    };

    // 4. Persiste na tabela `messages` (Espelho 100% fiel de tudo que entra e sai no WhatsApp)
    await upsertMessage(messageData);

    // (Foto de perfil já é atualizada com cache de 24h por `refreshContactInfo` acima — evita flood na Meta)

    // 5. Webhook externo (se habilitado na instância — com cache 60s)
    if (isRealtime) {
        const instance = await getCachedWebhookConfig(companyId, sessionId).catch(() => null);

        if (instance?.webhook_enabled && instance.webhook_url) {
            const webhookPayload = { ...messageData, pushName, participant: participantJid };
            dispatchWebhook(instance.webhook_url, 'message.upsert', webhookPayload, instance.id).catch(() => {});
        }
    }
};
