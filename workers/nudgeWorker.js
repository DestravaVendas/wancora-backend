// =============================================================================
// 🔔 NUDGE WORKER — Reengajamento Inteligente (Visualizou e Ignorou / Ritmo)
// =============================================================================
// Roda a cada 2 minutos. Para agentes com flow_config.nudge_config.enabled = true:
//   - Caso A (Visualizou - read_at IS NOT NULL):
//       Dispara após `read_timeout_minutes` (ex: 20 min) sem resposta do cliente.
//   - Caso B (Sem confirmação de leitura - read_at IS NULL):
//       Calcula o ritmo médio de resposta daquele contato na conversa e deduz
//       que ignorou após max(read_timeout_minutes, avgReplyMin * 3), com fallback
//       para `unread_fallback_minutes` (ex: 45 min).
//
// Hard Rules Anti-Spam:
//   - NUNCA envia para grupos, newsletters, broadcasts ou leads frios sem resposta prévia
//   - NUNCA envia se IA pausada (humano), bot_status off/paused ou em quarentena Anti-IA
//   - Respeita horário comercial (business_hours) e listening_mode (whitelist_only)
//   - Limite estrito de `max_nudges` (padrão 2) por turno sem resposta (Redis + RAM)
// =============================================================================

import { createClient } from '@supabase/supabase-js';
import { Logger } from '../utils/logger.js';
import { whatsappGateway } from '../services/gateway/whatsappGateway.js';
import { aiStateStore } from '../services/ai/aiStateStore.js';
import { campaignOptoutService } from '../services/campaigns/campaignOptoutService.js';
import getRedisClient from '../services/redisClient.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const FIRST_RUN_DELAY_MS = 50 * 1000;       // 50s após boot
const NUDGE_INTERVAL_MS  = 2 * 60 * 1000;   // Ciclo a cada 2 minutos
const LOOKBACK_HOURS     = 6;               // Analisa conversas ativas nas últimas 6h
const NUDGE_TTL_SECONDS  = 24 * 60 * 60;    // 24h de controle anti-loop por turno

const MAX_MEMORY_NUDGE = 5000;
const memoryNudgeCounts = new Map();
let isRunning = false;

const canonicalPhone = (jid) => {
    const raw = String(jid || '').split('@')[0].replace(/\D/g, '');
    if (raw.startsWith('55') && raw.length === 13 && raw[4] === '9') {
        return raw.slice(0, 4) + raw.slice(5);
    }
    return raw || String(jid || '');
};

const isWithinBusinessHours = (agent) => {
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

const getNudgeCount = async (key) => {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            const v = await redis.get(key);
            return v ? parseInt(v, 10) : 0;
        } catch {}
    }
    const entry = memoryNudgeCounts.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
        memoryNudgeCounts.delete(key);
        return 0;
    }
    return entry.count;
};

const incrementNudgeCount = async (key) => {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            const next = await redis.incr(key);
            if (next === 1) await redis.expire(key, NUDGE_TTL_SECONDS);
            return next;
        } catch {}
    }
    const prev = await getNudgeCount(key);
    const next = prev + 1;
    if (memoryNudgeCounts.size >= MAX_MEMORY_NUDGE && !memoryNudgeCounts.has(key)) {
        const oldestKey = memoryNudgeCounts.keys().next().value;
        if (oldestKey) memoryNudgeCounts.delete(oldestKey);
    }
    memoryNudgeCounts.set(key, { count: next, expiresAt: Date.now() + NUDGE_TTL_SECONDS * 1000 });
    return next;
};

const isInBotQuarantine = async (companyId, remoteJid) => {
    const contactKey = aiStateStore.normalizeContactKey(remoteJid);
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            const v = await redis.get(`ai:bot_quarantine:${companyId}:${contactKey}`);
            return Boolean(v);
        } catch {}
    }
    return false;
};

/**
 * Calcula o tempo médio (em minutos) que este contato costuma levar para responder
 * uma mensagem nossa, com base no histórico recente da conversa.
 */
const computeContactReplyRhythmMinutes = (msgsAsc) => {
    const intervals = [];
    for (let i = 0; i < msgsAsc.length - 1; i++) {
        const curr = msgsAsc[i];
        const next = msgsAsc[i + 1];
        if (curr.from_me === true && next.from_me === false) {
            const diffMin = (new Date(next.created_at).getTime() - new Date(curr.created_at).getTime()) / 60000;
            // Considera respostas humanas realistas entre 0.5 min e 60 min
            if (diffMin >= 0.5 && diffMin <= 60) {
                intervals.push(diffMin);
            }
        }
    }
    if (intervals.length === 0) return null;
    intervals.sort((a, b) => a - b);
    const mid = Math.floor(intervals.length / 2);
    return intervals.length % 2 !== 0 ? intervals[mid] : (intervals[mid - 1] + intervals[mid]) / 2;
};

const runNudgeCheck = async () => {
    if (isRunning) return;
    isRunning = true;

    try {
        // 1. Busca agentes ativos que possuem nudge_config habilitado
        const { data: activeAgents, error: agErr } = await supabase
            .from('agents')
            .select('id, company_id, name, instance_ids, is_default, flow_config')
            .eq('is_active', true);

        if (agErr || !activeAgents || activeAgents.length === 0) return;

        const nudgeAgentsByCompany = new Map();
        for (const ag of activeAgents) {
            const cfg = ag?.flow_config?.nudge_config;
            if (!cfg || cfg.enabled !== true) continue;
            if (!isWithinBusinessHours(ag)) continue;
            if (!nudgeAgentsByCompany.has(ag.company_id)) {
                nudgeAgentsByCompany.set(ag.company_id, []);
            }
            nudgeAgentsByCompany.get(ag.company_id).push(ag);
        }

        if (nudgeAgentsByCompany.size === 0) return;

        const now = Date.now();
        const lookbackIso = new Date(now - LOOKBACK_HOURS * 60 * 60 * 1000).toISOString();

        for (const [companyId, companyAgents] of nudgeAgentsByCompany.entries()) {
            const companyAICfg = await aiStateStore.getCompanyAIConfig(companyId);
            const listeningMode = companyAICfg?.aiConfig?.listening_mode || 'open';

            const { data: msgsRaw, error: msgErr } = await supabase
                .from('messages')
                .select('id, whatsapp_id, session_id, remote_jid, from_me, content, created_at, read_at, leads(bot_status)')
                .eq('company_id', companyId)
                .gte('created_at', lookbackIso)
                .not('remote_jid', 'like', '%@g.us')
                .not('remote_jid', 'like', '%@newsletter')
                .not('remote_jid', 'like', '%@broadcast')
                .neq('remote_jid', 'status@broadcast')
                .eq('is_deleted', false)
                .order('created_at', { ascending: false })
                .limit(500);

            if (msgErr || !msgsRaw || msgsRaw.length === 0) continue;
            // Reverte para ordem cronológica (garante que pegamos as 500 mais RECENTES e não as mais antigas)
            const msgs = [...msgsRaw].reverse();

            // Agrupa mensagens em ordem cronológica por (instância + telefone canônico BR) para não misturar chips
            const chats = new Map();
            for (const m of msgs) {
                const cPhone = canonicalPhone(m.remote_jid);
                const key = `${m.session_id || 'default'}:${cPhone}`;
                if (!chats.has(key)) chats.set(key, { canonPhone: cPhone, msgs: [] });
                chats.get(key).msgs.push(m);
            }

            for (const { canonPhone, msgs: chatMsgs } of chats.values()) {
                const lastMsg = chatMsgs[chatMsgs.length - 1];

                // 1. Última mensagem precisa ser NOSSA (estamos esperando resposta do lead)
                if (!lastMsg || lastMsg.from_me !== true) continue;

                // 2. Exige que o lead já tenha respondido ao menos 1x na conversa (NUNCA cutuca lead frio!)
                const lastUserMsg = [...chatMsgs].reverse().find(m => m.from_me === false);
                if (!lastUserMsg) continue;

                // 3. Respeita bot_status do lead no CRM + Blacklist (is_ignored) + Lista de Cancelados (Opt-Out) + STOP de Campanha/Fluxo
                const leadData = Array.isArray(lastMsg.leads) ? lastMsg.leads[0] : lastMsg.leads;
                if (leadData && (leadData.bot_status === 'off' || leadData.bot_status === 'paused')) continue;

                const isIgnored = await aiStateStore.isContactIgnored(companyId, lastMsg.remote_jid).catch(() => false);
                if (isIgnored) continue;

                const activeOptout = await campaignOptoutService.getActiveOptout(companyId, canonPhone).catch(() => null);
                if (activeOptout) continue;

                const authPassForStop = await aiStateStore.getLeadAuthorization(companyId, canonPhone).catch(() => null);
                if (authPassForStop?.campaignId) {
                    const [{ data: campCheck }, { data: flowCheck }] = await Promise.all([
                        supabase.from('campaigns').select('status, ai_active').eq('id', authPassForStop.campaignId).maybeSingle(),
                        supabase.from('campaign_flows').select('status, ai_active').eq('id', authPassForStop.campaignId).maybeSingle()
                    ]);
                    if (campCheck && (campCheck.ai_active === false || campCheck.status === 'stopped' || campCheck.status === 'cancelled')) {
                        continue;
                    }
                    if (flowCheck && (flowCheck.ai_active === false || flowCheck.status === 'stopped' || flowCheck.status === 'archived')) {
                        continue;
                    }
                }

                // 4. Seleciona o agente compatível com a instância da conversa
                const agent = companyAgents.find(a => {
                    if (!a.instance_ids || a.instance_ids.length === 0) return true;
                    return a.instance_ids.includes(lastMsg.session_id);
                }) || companyAgents.find(a => a.is_default) || companyAgents[0];

                if (!agent) continue;

                const nudgeCfg = agent.flow_config.nudge_config;
                const readTimeoutMin = Math.max(5, Number(nudgeCfg.read_timeout_minutes) || 20);
                const unreadFallbackMin = Math.max(readTimeoutMin, Number(nudgeCfg.unread_fallback_minutes) || 45);
                let maxNudges = Math.max(1, Math.min(Number(nudgeCfg.max_nudges) || 2, 3));
                const configuredMessages = Array.isArray(nudgeCfg.messages) && nudgeCfg.messages.length > 0
                    ? nudgeCfg.messages.map(s => String(s || '').trim()).filter(Boolean)
                    : ['?', 'Conseguiu ver minha mensagem?'];

                // 4.1 📆 HARMONIA CADÊNCIA × REENGAJAMENTO:
                // Se o lead possui cadência ativa/recente, respeita a política definida na cadência
                // ('disable' = desativa nudge para não insistir demais | 'single' = no máximo 1 tentativa)
                const phoneVariantsForCadence = [
                    canonPhone,
                    ...(canonPhone.startsWith('55') && canonPhone.length === 12
                        ? [canonPhone.slice(0, 4) + '9' + canonPhone.slice(4)]
                        : [])
                ];
                const { data: activeCadence } = await supabase
                    .from('campaign_cadence_enrollments')
                    .select('status, campaigns(cadence_config)')
                    .eq('company_id', companyId)
                    .in('phone', phoneVariantsForCadence)
                    .in('status', ['active', 'replied'])
                    .order('updated_at', { ascending: false })
                    .limit(1)
                    .maybeSingle();

                if (activeCadence) {
                    const cadCamp = Array.isArray(activeCadence.campaigns) ? activeCadence.campaigns[0] : activeCadence.campaigns;
                    const nudgePolicy = cadCamp?.cadence_config?.nudge_policy || 'disable';
                    if (nudgePolicy === 'disable') continue;
                    if (nudgePolicy === 'single') maxNudges = 1;
                }

                // Se o lead está em um Fluxo Visual de Campanha ativo (ex: cadência de nós), não compete enviando nudge extra
                const { data: activeFlowRun } = await supabase
                    .from('campaign_flow_runs')
                    .select('id, leads!inner(phone)')
                    .eq('company_id', companyId)
                    .in('status', ['running', 'waiting_delay', 'waiting_reply'])
                    .in('leads.phone', phoneVariantsForCadence)
                    .limit(1)
                    .maybeSingle();
                if (activeFlowRun) continue;

                // 5. Checa se já atingiu o limite de nudges para este turno sem resposta
                const nudgeKey = `ai:nudge:${companyId}:${canonPhone}:${lastUserMsg.whatsapp_id || lastUserMsg.id}`;
                const sentNudges = await getNudgeCount(nudgeKey);
                if (sentNudges >= maxNudges) continue;

                // 6. Calcula se o tempo de silêncio estourou (Caso A: Visualizou | Caso B: Sem recibo azul → ritmo do cliente)
                const lastSentMs = new Date(lastMsg.created_at).getTime();
                let shouldNudge = false;
                let triggerReason = '';

                if (lastMsg.read_at) {
                    const readMs = new Date(lastMsg.read_at).getTime();
                    const elapsedSinceReadMin = (now - readMs) / 60000;
                    if (elapsedSinceReadMin >= readTimeoutMin) {
                        shouldNudge = true;
                        triggerReason = `read_ignored(${Math.round(elapsedSinceReadMin)}m>=${readTimeoutMin}m)`;
                    }
                } else {
                    const elapsedSinceSentMin = (now - lastSentMs) / 60000;
                    const medianReplyMin = computeContactReplyRhythmMinutes(chatMsgs);
                    const adaptiveThresholdMin = medianReplyMin !== null
                        ? Math.max(readTimeoutMin, Math.min(Math.round(medianReplyMin * 3), Math.round(unreadFallbackMin * 1.5)))
                        : unreadFallbackMin;

                    if (elapsedSinceSentMin >= adaptiveThresholdMin) {
                        shouldNudge = true;
                        triggerReason = medianReplyMin !== null
                            ? `rhythm_deduced(${Math.round(elapsedSinceSentMin)}m>=${adaptiveThresholdMin}m,med=${medianReplyMin.toFixed(1)}m)`
                            : `unread_fallback(${Math.round(elapsedSinceSentMin)}m>=${unreadFallbackMin}m)`;
                    }
                }

                if (!shouldNudge) continue;

                // 7. Checagens finais de segurança (pausa humana, quarentena Anti-IA e whitelist_only)
                const [pauseState, quarantined] = await Promise.all([
                    aiStateStore.isAIPaused(companyId, lastMsg.remote_jid),
                    isInBotQuarantine(companyId, lastMsg.remote_jid)
                ]);
                if (pauseState.paused || quarantined) continue;

                if (listeningMode === 'whitelist_only') {
                    const authPass = await aiStateStore.getLeadAuthorization(companyId, lastMsg.remote_jid);
                    if (!authPass?.authorized) continue;
                }

                // 8. Escolhe a mensagem do nudge atual (ex: 1º = "?", 2º = "Conseguiu ver minha mensagem?")
                const nudgeText = configuredMessages[Math.min(sentNudges, configuredMessages.length - 1)];
                if (!nudgeText || !lastMsg.session_id) continue;

                await incrementNudgeCount(nudgeKey);
                await whatsappGateway.sendText({
                    sessionId: lastMsg.session_id,
                    companyId,
                    to: lastMsg.remote_jid,
                    text: nudgeText,
                    origin: 'ai'
                });

                console.log(`🔔 [NUDGE] Reengajamento #${sentNudges + 1} enviado para ${lastMsg.remote_jid} (${triggerReason}): "${nudgeText}"`);
            }
        }
    } catch (e) {
        Logger.error('nudge', 'Erro no Nudge Worker', { error: e.message });
    } finally {
        isRunning = false;
    }
};

export const startNudgeWorker = () => {
    console.log(`🔔 [NUDGE] Worker de Reengajamento Inteligente iniciado (ciclo 2 min).`);
    const bootTimer = setTimeout(() => {
        runNudgeCheck();
        const iv = setInterval(runNudgeCheck, NUDGE_INTERVAL_MS);
        if (typeof iv.unref === 'function') iv.unref();
    }, FIRST_RUN_DELAY_MS);
    if (typeof bootTimer.unref === 'function') bootTimer.unref();
};
