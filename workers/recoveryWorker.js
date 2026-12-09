// =============================================================================
// 🔄 RECOVERY WATCHDOG — Anti-Vácuo de Conversas Recentes
// =============================================================================
// Roda a cada 2 minutos E automaticamente 15s após qualquer reconexão do WhatsApp.
// Identifica CONVERSAS RECENTES (últimas 3h) onde a última mensagem real é do
// cliente (from_me = false) e ninguém (nem IA nem humano) respondeu depois.
//
// Hard Rules:
//   - Ignora grupos (@g.us), newsletters (@newsletter) e broadcasts
//   - Ignora conversas onde a última mensagem é nossa (from_me = true)
//   - Aplica Anti-Bot Guard (detectAutomatedOrBotMessage) para NUNCA responder URAs/robôs
//   - Respeita silêncio intencional (BOT_DETECTED, NO_REPLY_DECISION, HUMAN_PAUSED)
//   - Respeita pausa humana (isAIPaused), bot_status ('off'/'paused') e whitelist_only
//   - Deduplicação idempotente (Redis + RAM fallback): máx 2 tentativas por mensagem em 4h
// =============================================================================

import { createClient } from '@supabase/supabase-js';
import { Logger } from '../utils/logger.js';
import { enqueueAIAfterDebounce } from '../services/scheduler/aiQueue.js';
import { detectAutomatedOrBotMessage } from '../services/scheduler/sentinel.js';
import { aiStateStore } from '../services/ai/aiStateStore.js';
import { leadTracker } from '../services/tracking/leadTracker.js';
import { campaignOptoutService } from '../services/campaigns/campaignOptoutService.js';
import getRedisClient from '../services/redisClient.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// --- CONSTANTES DE TIMING ---
const FIRST_RUN_DELAY_MS            = 35 * 1000;           // 1ª varredura 35s após boot
const WATCHDOG_INTERVAL_MS          = 2  * 60 * 1000;      // Roda a cada 2 minutos
const MIN_UNANSWERED_AGE_MS         = 60 * 1000;           // Mínimo: 60s (respeita debounce de 4s em tempo real)
const RECENT_CONVERSATION_WINDOW_MS = 12 * 60 * 60 * 1000; // Últimas 12 horas (retomada pós-desconexão longa)
const MAX_RECOVERY_ATTEMPTS         = 3;                   // Máximo de tentativas por mensagem
const RECOVERY_TTL_SECONDS          = 14 * 60 * 60;        // TTL 14h na trava anti-loop

const SKIP_AI_ERRORS = new Set([
    'BOT_DETECTED',
    'NO_REPLY_DECISION',
    'HUMAN_PAUSED',
    'OPTOUT_IGNORED',
    'CAMPAIGN_STOPPED',
    'INVALID_API_KEY',
    'FALHA_ATENDIMENTO_DEFINITIVA'
]);

const FAILURE_TAG = 'FALHA_ATENDIMENTO';

// Fallback em RAM caso Redis não esteja pronto (com cap LRU anti-leak)
const MAX_MEMORY_ATTEMPTS = 5000;
const memoryAttempts = new Map();
let isRunningGlobal = false;
const runningSessions = new Set();

const isAgentWithinBusinessHours = (agent) => {
    const config = agent?.flow_config?.business_hours;
    if (!config || config.enabled !== true) return true;
    try {
        const tz = config.timezone || 'America/Sao_Paulo';
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            hour: 'numeric',
            minute: 'numeric',
            hour12: false
        }).format(new Date()).split(':');
        const h24 = parseInt(parts[0], 10) === 24 ? 0 : parseInt(parts[0], 10);
        const currentMin = h24 * 60 + (parseInt(parts[1], 10) || 0);
        const toMin = (s) => {
            const [h, m] = String(s || '00:00').split(':').map(n => parseInt(n, 10) || 0);
            return h * 60 + m;
        };
        const startMin = toMin(config.start || '08:00');
        const endMin = toMin(config.end || '20:00');
        return startMin <= endMin
            ? (currentMin >= startMin && currentMin < endMin)
            : (currentMin >= startMin || currentMin < endMin);
    } catch {
        return true;
    }
};

const getAttemptCount = async (companyId, whatsappId) => {
    const key = `ai:recovery:msg:${companyId}:${whatsappId}`;
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            const val = await redis.get(key);
            return val ? parseInt(val, 10) : 0;
        } catch {}
    }
    const entry = memoryAttempts.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
        memoryAttempts.delete(key);
        return 0;
    }
    return entry.count;
};

const incrementAttemptCount = async (companyId, whatsappId) => {
    const key = `ai:recovery:msg:${companyId}:${whatsappId}`;
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            const next = await redis.incr(key);
            if (next === 1) await redis.expire(key, RECOVERY_TTL_SECONDS);
            return next;
        } catch {}
    }
    const prev = await getAttemptCount(companyId, whatsappId);
    const next = prev + 1;
    if (memoryAttempts.size >= MAX_MEMORY_ATTEMPTS && !memoryAttempts.has(key)) {
        const oldestKey = memoryAttempts.keys().next().value;
        if (oldestKey) memoryAttempts.delete(oldestKey);
    }
    memoryAttempts.set(key, { count: next, expiresAt: Date.now() + RECOVERY_TTL_SECONDS * 1000 });
    return next;
};

/**
 * Re-enfileira uma mensagem no BullMQ (ou fallback direto se sem Redis).
 * Resolve @lid para phone JID antes de disparar o Sentinel.
 */
const requeueMessage = async (msg) => {
    try {
        let resolvedJid = msg.remote_jid;
        if (resolvedJid.includes('@lid')) {
            const { data: mapping } = await supabase
                .from('identity_map')
                .select('phone_jid')
                .eq('lid_jid', resolvedJid)
                .eq('company_id', msg.company_id)
                .maybeSingle();

            if (mapping?.phone_jid) {
                resolvedJid = mapping.phone_jid;
                console.log(`🔗 [WATCHDOG] LID resolvido: ${msg.remote_jid} → ${resolvedJid}`);
            } else {
                const { data: contact } = await supabase
                    .from('contacts')
                    .select('phone')
                    .eq('jid', resolvedJid)
                    .eq('company_id', msg.company_id)
                    .not('phone', 'is', null)
                    .maybeSingle();
                if (contact?.phone) {
                    const cleanPhone = contact.phone.replace(/\D/g, '');
                    const lidDigits = resolvedJid.split('@')[0].replace(/\D/g, '');
                    if (cleanPhone.length >= 8 && cleanPhone.length <= 15 && cleanPhone !== lidDigits) {
                        resolvedJid = `${cleanPhone}@s.whatsapp.net`;
                    }
                }
            }
        }

        const payload = {
            whatsapp_id:   msg.whatsapp_id,
            content:       msg.content,
            remote_jid:    resolvedJid,
            company_id:    msg.company_id,
            from_me:       false,
            message_type:  msg.message_type,
            transcription: msg.transcription || null,
            created_at:    msg.created_at,
            session_id:    msg.session_id,
            tracking_code: msg.tracking_code || null,
            is_recovery:   true // Aceita retomada de conversas de até 12h no vácuo
        };

        await enqueueAIAfterDebounce(payload);
        console.log(`[INFO] [ANTI-VÁCUO] Conversa retomada direto no Baileys: ${resolvedJid} (msg=${msg.whatsapp_id})`);
    } catch (e) {
        Logger.error('watchdog', `Falha ao re-enfileirar msg ${msg.whatsapp_id}`, { error: e.message }, msg.company_id);
    }
};

/**
 * Marca o lead com a tag FALHA_ATENDIMENTO após esgotar as tentativas de recovery.
 */
const markAsFailure = async (msg) => {
    try {
        const purePhone = msg.remote_jid.split('@')[0].replace(/\D/g, '');
        const phoneVariants = new Set([purePhone]);
        if (purePhone.startsWith('55') && purePhone.length === 13 && purePhone[4] === '9') {
            phoneVariants.add(purePhone.slice(0, 4) + purePhone.slice(5));
            phoneVariants.add(purePhone.slice(2));
            phoneVariants.add(purePhone.slice(2, 4) + purePhone.slice(5));
        } else if (purePhone.startsWith('55') && purePhone.length === 12) {
            phoneVariants.add(purePhone.slice(0, 4) + '9' + purePhone.slice(4));
            phoneVariants.add(purePhone.slice(2));
            phoneVariants.add(purePhone.slice(2, 4) + '9' + purePhone.slice(4));
        }

        const { data: lead } = await supabase.from('leads')
            .select('id, tags, name')
            .eq('company_id', msg.company_id)
            .in('phone', Array.from(phoneVariants))
            .limit(1)
            .maybeSingle();

        await supabase.from('messages')
            .update({ ai_processed: true, ai_error: 'FALHA_ATENDIMENTO_DEFINITIVA' })
            .eq('whatsapp_id', msg.whatsapp_id)
            .eq('company_id', msg.company_id);

        if (!lead) return;

        const currentTags = Array.isArray(lead.tags) ? lead.tags : [];
        if (currentTags.includes(FAILURE_TAG)) return;

        await supabase.from('leads')
            .update({ tags: [...currentTags, FAILURE_TAG] })
            .eq('id', lead.id)
            .eq('company_id', msg.company_id);

        Logger.warn('watchdog',
            `[FALHA_ATENDIMENTO] Lead "${lead.name}" (${purePhone}) sem resposta após ${MAX_RECOVERY_ATTEMPTS} tentativas de recovery.`,
            { lead_id: lead.id, msg_id: msg.whatsapp_id, jid: msg.remote_jid },
            msg.company_id
        );
    } catch (e) {
        Logger.error('watchdog', `Erro ao marcar FALHA_ATENDIMENTO para ${msg.whatsapp_id}`, { error: e.message }, msg.company_id);
    }
};

const canonicalChatKey = (companyId, remoteJid) => {
    const raw = String(remoteJid || '').split('@')[0].replace(/\D/g, '');
    // Unifica variantes BR com/sem 9º dígito na mesma chave de conversa
    const canonical = (raw.startsWith('55') && raw.length === 13 && raw[4] === '9')
        ? raw.slice(0, 4) + raw.slice(5)
        : (raw || remoteJid);
    return `${companyId}:${canonical}`;
};

/**
 * Varredura principal de conversas recentes no vácuo.
 * Usa sinal real do WhatsApp/Baileys (contacts.unread_count) + histórico de mensagens
 * normalizado por telefone BR (8/9 dígitos) para NUNCA re-disparar para quem já foi atendido.
 */
export const runRecoveryCheck = async (sessionFilter = null) => {
    const sessionLockKey = sessionFilter?.sessionId || null;
    if (sessionLockKey) {
        if (runningSessions.has(sessionLockKey)) return;
        runningSessions.add(sessionLockKey);
    } else {
        if (isRunningGlobal) return;
        isRunningGlobal = true;
    }

    try {
        const now = Date.now();
        const windowStartIso = new Date(now - RECENT_CONVERSATION_WINDOW_MS).toISOString();

        // Busca mensagens recentes (enviadas E recebidas) das últimas 12h para saber com 100%
        // de precisão qual foi a ÚLTIMA mensagem real de cada conversa individual.
        let query = supabase
            .from('messages')
            .select('whatsapp_id, company_id, session_id, remote_jid, from_me, content, message_type, transcription, created_at, ai_processed, ai_error, leads(bot_status)')
            .gte('created_at', windowStartIso)
            .not('remote_jid', 'like', '%@g.us')
            .not('remote_jid', 'like', '%@newsletter')
            .not('remote_jid', 'like', '%@broadcast')
            .neq('remote_jid', 'status@broadcast')
            .eq('is_deleted', false)
            .order('created_at', { ascending: false })
            .limit(400);

        if (sessionFilter?.companyId) {
            query = query.eq('company_id', sessionFilter.companyId);
        }
        if (sessionFilter?.sessionId) {
            query = query.eq('session_id', sessionFilter.sessionId);
        }

        const { data: recentMsgs, error } = await query;
        if (error) {
            Logger.error('watchdog', 'Erro ao consultar conversas recentes no Anti-Vácuo', { error: error.message });
        }

        // Agrupa por telefone canônico BR (unifica 8 e 9 dígitos): 1º item = última mensagem real
        const latestByChat = new Map();
        const userTurnCountByChat = new Map();

        for (const msg of (recentMsgs || [])) {
            const chatKey = canonicalChatKey(msg.company_id, msg.remote_jid);
            if (!latestByChat.has(chatKey)) {
                latestByChat.set(chatKey, msg);
            }
            if (msg.from_me === false) {
                userTurnCountByChat.set(chatKey, (userTurnCountByChat.get(chatKey) || 0) + 1);
            }
        }

        // 🎯 [CAMADA RAM — LEAD TRACKER] Complementa com leads rastreados em RAM cujo último turno foi do cliente
        // Garante retomada mesmo se o espelho do Supabase atrasou ou oscilou!
        const ramUnanswered = leadTracker.getUnansweredTrackedLeads({
            companyId: sessionFilter?.companyId || null,
            sessionId: sessionFilter?.sessionId || null,
            minAgeMs: MIN_UNANSWERED_AGE_MS,
            maxAgeMs: RECENT_CONVERSATION_WINDOW_MS
        });
        for (const { record, lastMessage } of ramUnanswered) {
            const targetJid = record.jid || record.lid || (record.phone ? `${record.phone}@s.whatsapp.net` : null);
            if (!targetJid) continue;
            const chatKey = canonicalChatKey(record.company_id, targetJid);
            if (!latestByChat.has(chatKey)) {
                latestByChat.set(chatKey, {
                    whatsapp_id: lastMessage.whatsapp_id || lastMessage.tracking_code,
                    company_id: record.company_id,
                    session_id: lastMessage.session_id || record.session_id,
                    remote_jid: targetJid,
                    from_me: false,
                    content: lastMessage.content,
                    message_type: lastMessage.message_type || 'text',
                    transcription: null,
                    created_at: lastMessage.timestamp,
                    ai_processed: false,
                    ai_error: null,
                    tracking_code: lastMessage.tracking_code,
                    leads: null
                });
            }
        }

        if (latestByChat.size === 0) return;

        // Busca unread_count sincronizado pelo Baileys em public.contacts (com filtro multi-tenant de company_id)
        const inboundLatest = Array.from(latestByChat.values()).filter(m => m.from_me === false);
        const candidateJids = Array.from(new Set(inboundLatest.map(m => m.remote_jid)));
        const candidateCompanyIds = Array.from(new Set(inboundLatest.map(m => m.company_id).filter(Boolean)));

        const unreadMap = new Map();
        if (candidateJids.length > 0 && candidateCompanyIds.length > 0) {
            const { data: contactRows } = await supabase
                .from('contacts')
                .select('company_id, jid, unread_count')
                .in('company_id', candidateCompanyIds)
                .in('jid', candidateJids);

            if (contactRows) {
                for (const c of contactRows) {
                    const ck = canonicalChatKey(c.company_id, c.jid);
                    const prev = unreadMap.get(ck) || 0;
                    unreadMap.set(ck, Math.max(prev, Number(c.unread_count || 0)));
                }
            }
        }

        const candidates = [];
        for (const [chatKey, latest] of latestByChat.entries()) {
            // 1. Se a última mensagem da conversa é NOSSA (IA ou humano), não está no vácuo
            if (latest.from_me !== false) continue;

            // 2. Ignora mensagens com menos de 60s (debounce em tempo real ainda pode estar rodando)
            const msgAgeMs = now - new Date(latest.created_at).getTime();
            if (msgAgeMs < MIN_UNANSWERED_AGE_MS) continue;

            // 3. Ignora silêncios intencionais já decididos pelo Sentinel
            if (latest.ai_error && SKIP_AI_ERRORS.has(latest.ai_error)) continue;

            // 4. 🛡️ VERIFICAÇÃO DIRETA DO ESTADO NO WHATSAPP (BAILEYS):
            const unreadCount = unreadMap.get(chatKey) || 0;
            const isUnprocessed = latest.ai_processed === false || latest.ai_processed === null;
            const isRetryableError = latest.ai_error === 'RATE_LIMIT_429';
            if (!isUnprocessed && !isRetryableError && unreadCount <= 0) {
                continue;
            }

            // 5. Ignora mensagens sem texto/transcrição (ex: protocolo/reação vazia)
            const effectiveText = (latest.transcription || latest.content || '').trim();
            if (!effectiveText) continue;

            // 6. Ignora leads com bot desligado/pausado no CRM
            const leadData = Array.isArray(latest.leads) ? latest.leads[0] : latest.leads;
            if (leadData && (leadData.bot_status === 'off' || leadData.bot_status === 'paused')) continue;

            candidates.push({
                msg: latest,
                text: effectiveText,
                isFirstUserTurn: (userTurnCountByChat.get(chatKey) || 1) <= 1
            });
        }

        if (candidates.length === 0) return;

        let recoveredCount = 0;

        for (const { msg, text, isFirstUserTurn } of candidates) {
            // 6. Anti-Bot Guard: NUNCA responder URAs, robôs ou saudações automáticas de WhatsApp Business
            const botCheck = detectAutomatedOrBotMessage(text, isFirstUserTurn);
            if (botCheck.isBot) {
                await supabase.from('messages')
                    .update({ ai_processed: true, ai_error: 'BOT_DETECTED' })
                    .eq('whatsapp_id', msg.whatsapp_id)
                    .eq('company_id', msg.company_id);
                continue;
            }

            // 7. Checa pausa humana, opt-out ativo e configuração da empresa
            const purePhone = String(msg.remote_jid || '').split('@')[0].replace(/\D/g, '');
            const [pauseState, companyAICfg, activeOptout] = await Promise.all([
                aiStateStore.isAIPaused(msg.company_id, msg.remote_jid),
                aiStateStore.getCompanyAIConfig(msg.company_id),
                purePhone ? campaignOptoutService.getActiveOptout(msg.company_id, purePhone).catch(() => null) : Promise.resolve(null)
            ]);
            if (pauseState.paused) continue;
            if (activeOptout) {
                await supabase.from('messages')
                    .update({ ai_processed: true, ai_error: 'OPTOUT_IGNORED' })
                    .eq('whatsapp_id', msg.whatsapp_id)
                    .eq('company_id', msg.company_id);
                continue;
            }

            // 7.1 Respeita horário comercial (business_hours) dos agentes da empresa SEM queimar tentativas!
            const activeAgents = Array.isArray(companyAICfg?.agents) ? companyAICfg.agents : [];
            if (activeAgents.length === 0) continue;
            const compatibleAgents = activeAgents.filter(a => !Array.isArray(a.instance_ids) || a.instance_ids.length === 0 || !msg.session_id || a.instance_ids.includes(msg.session_id));
            const agentsToCheck = compatibleAgents.length > 0 ? compatibleAgents : activeAgents;
            if (!agentsToCheck.some(a => isAgentWithinBusinessHours(a))) {
                continue; // Fora do expediente: aguarda próximo expediente sem marcar FALHA_ATENDIMENTO
            }

            const listeningMode = companyAICfg?.aiConfig?.listening_mode || 'open';
            if (listeningMode === 'whitelist_only') {
                const authPass = await aiStateStore.getLeadAuthorization(msg.company_id, msg.remote_jid).catch(() => null);
                let isAuthorized = Boolean(authPass?.authorized);
                if (!isAuthorized) {
                    const tracked = await leadTracker.resolveFast(msg.company_id, {
                        jid: !msg.remote_jid.includes('@lid') ? msg.remote_jid : null,
                        lid: msg.remote_jid.includes('@lid') ? msg.remote_jid : null,
                        phone: !msg.remote_jid.includes('@lid') ? purePhone : null,
                        trackingCode: msg.tracking_code || null
                    });
                    if (tracked?.campaign_id || tracked?.agent_id) {
                        isAuthorized = true;
                    }
                }
                if (!isAuthorized) continue;
            }

            // 8. Trava idempotente anti-loop (máx 3 tentativas por mensagem)
            const attempts = await getAttemptCount(msg.company_id, msg.whatsapp_id);
            if (attempts >= MAX_RECOVERY_ATTEMPTS) {
                await markAsFailure(msg);
                continue;
            }

            await incrementAttemptCount(msg.company_id, msg.whatsapp_id);
            await requeueMessage(msg);
            recoveredCount++;
        }

        if (recoveredCount > 0) {
            const scope = sessionFilter?.sessionId ? `sessão ${sessionFilter.sessionId}` : 'global';
            console.log(`🛡️ [ANTI-VÁCUO] Varredura (${scope}) recuperou ${recoveredCount} conversa(s) recente(s) sem resposta.`);
        }
    } catch (e) {
        Logger.error('watchdog', 'Erro geral no Recovery Watchdog', { error: e.message });
    } finally {
        if (sessionLockKey) runningSessions.delete(sessionLockKey);
        else isRunningGlobal = false;
    }
};

/**
 * Dispara uma varredura imediata de anti-vácuo para uma sessão específica
 * (chamado automaticamente 15s após o WhatsApp reconectar).
 */
export const triggerSessionRecovery = async (sessionId, companyId) => {
    console.log(`🔄 [ANTI-VÁCUO] Verificando conversas recentes sem resposta após reconexão de ${sessionId}...`);
    await runRecoveryCheck({ sessionId, companyId });
};

/**
 * Inicializa o Recovery Watchdog periódico.
 */
export const startRecoveryWatchdog = () => {
    console.log(`[INFO] [WATCHDOG] Anti-Vácuo iniciado (1ª varredura em 35s, ciclo a cada 2 min, janela 12h + LeadTracker RAM).`);

    setTimeout(() => {
        runRecoveryCheck();
        setInterval(() => runRecoveryCheck(), WATCHDOG_INTERVAL_MS).unref();
    }, FIRST_RUN_DELAY_MS).unref();
};
