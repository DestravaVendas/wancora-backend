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
    } else if (participantJid && !fromMe && pushName) {
        // Participante de grupo: salva nome/push_name para exibir dentro do grupo,
        // mas força last_message_at: null para JAMAIS poluir o Inbox privado!
        await upsertContact(participantJid, companyId, pushName, null, false, null, false, null, {
            last_message_at: null
        });
        if (isRealtime && fetchProfilePic && sock) {
            refreshContactInfo(sock, participantJid, companyId, pushName).catch(() => {});
        }
    }

    // 2. Garantia de Lead + Espelho visual de Pausa Humana (quando respondeu no celular)
    let leadId = null;
    if (!isGroup) {
        const myJid = sock ? normalizeJid(sock.user?.id) : null;
        if (isRealtime || createLead) {
            await ensureLeadExists(jid, companyId, contactPushName, myJid);
            if ((isRealtime || fetchProfilePic) && sock) {
                refreshContactInfo(sock, jid, companyId, contactPushName).catch(() => {});
            }
        }

        const purePhone = jid.split('@')[0].replace(/\D/g, '');
        let { data: lead } = await supabase
            .from('leads')
            .select('id')
            .eq('phone', purePhone)
            .eq('company_id', companyId)
            .maybeSingle();

        if (!lead && purePhone.startsWith('55') && purePhone.length > 10) {
            const { data: fallbackLead } = await supabase
                .from('leads')
                .select('id')
                .eq('phone', purePhone.substring(2))
                .eq('company_id', companyId)
                .maybeSingle();
            lead = fallbackLead;
        }

        if (lead) {
            leadId = lead.id;
            if (pauseLeadInDb) {
                await supabase
                    .from('leads')
                    .update({ bot_status: 'paused', updated_at: new Date() })
                    .eq('id', lead.id)
                    .eq('company_id', companyId);
            }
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

    // 5. Webhook externo (se habilitado na instância)
    if (isRealtime) {
        const { data: instance } = await supabase
            .from('instances')
            .select('webhook_url, webhook_enabled, id')
            .eq('session_id', sessionId)
            .maybeSingle();

        if (instance?.webhook_enabled && instance.webhook_url) {
            const webhookPayload = { ...messageData, pushName, participant: participantJid };
            dispatchWebhook(instance.webhook_url, 'message.upsert', webhookPayload, instance.id);
        }
    }
};
