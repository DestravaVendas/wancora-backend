import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI } from "@google/genai";
import { sendMessage } from '../services/baileys/sender.js';
import { getSessionId } from '../controllers/whatsappController.js';
import { updateCampaignStats } from '../services/crm/sync.js';
import { aiStateStore } from '../services/ai/aiStateStore.js';
import { leadTracker } from '../services/tracking/leadTracker.js';
import { campaignOptoutService } from '../services/campaigns/campaignOptoutService.js';
import { campaignQueue } from './campaignQueue.js';
import { renderCampaignMessage } from '../controllers/campaignController.js';
import { formatTinyInstruction } from '../utils/tinyFont.js';
import { delay } from 'baileys';

// Conexão Redis para o Worker (suporte rediss:// TLS — só instancia se REDIS_URL existir)
const redisUrl = process.env.REDIS_URL;
let connection = null;
if (redisUrl) {
    const redisOpts = { maxRetriesPerRequest: null };
    if (redisUrl.startsWith('rediss://')) {
        redisOpts.tls = { rejectUnauthorized: false };
    }
    connection = new IORedis(redisUrl, redisOpts);

    // Rate-limit de logs de erro de conexão Redis (máx 1x a cada 30s para evitar flood no Render)
    let lastCampaignRedisErrLog = 0;
    connection.on('error', (err) => {
        const now = Date.now();
        if (now - lastCampaignRedisErrLog > 30000) {
            lastCampaignRedisErrLog = now;
            console.error(`[CRITICAL] [CAMPAIGN WORKER REDIS] Falha na conexão Redis: ${err?.message || err}`);
        }
    });
} else {
    console.warn('⚠️ [CAMPAIGN WORKER] REDIS_URL não definida. Worker de campanhas em espera.');
}

// Cliente Supabase Service Role
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// Calcula quantos ms faltam até a próxima abertura da janela de horário/dias (0 se já estiver dentro)
const getDelayUntilWindowOpenMs = (win) => {
    if (!win?.enabled) return 0;
    const tz = win.timezone || 'America/Sao_Paulo';
    const allowedDays = Array.isArray(win.daysOfWeek) && win.daysOfWeek.length > 0 ? win.daysOfWeek : [1, 2, 3, 4, 5];
    const [sh, sm] = String(win.startHour || '08:00').split(':').map(Number);
    const [eh, em] = String(win.endHour || '19:00').split(':').map(Number);
    const startMin = (Number.isFinite(sh) ? sh : 8) * 60 + (Number.isFinite(sm) ? sm : 0);
    const endMin = (Number.isFinite(eh) ? eh : 19) * 60 + (Number.isFinite(em) ? em : 0);

    try {
        const now = new Date();
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).formatToParts(now);

        const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const wd = dayMap[parts.find(p => p.type === 'weekday')?.value] ?? now.getDay();
        const rawHr = Number(parts.find(p => p.type === 'hour')?.value || 0);
        const hr = rawHr === 24 ? 0 : rawHr;
        const mn = Number(parts.find(p => p.type === 'minute')?.value || 0);
        const curMin = hr * 60 + mn;

        if (allowedDays.includes(wd) && curMin >= startMin && curMin < endMin) {
            return 0;
        }

        // Busca o próximo dia permitido (até 7 dias)
        for (let offset = 0; offset <= 7; offset++) {
            const candidateDay = (wd + offset) % 7;
            if (!allowedDays.includes(candidateDay)) continue;
            if (offset === 0 && curMin < startMin) {
                return (startMin - curMin) * 60 * 1000;
            }
            if (offset > 0) {
                const minutesLeftToday = 1440 - curMin;
                const totalMinutes = minutesLeftToday + (offset - 1) * 1440 + startMin;
                return totalMinutes * 60 * 1000;
            }
        }
    } catch {
        return 0;
    }
    return 60 * 60 * 1000;
};

const personalizeWithAI = async (companyId, baseMessage, aiCfg) => {
    if (!aiCfg?.enabled || !baseMessage) return baseMessage;
    try {
        const cfg = await aiStateStore.getCompanyAIConfig(companyId);
        const apiKey = (cfg?.aiConfig?.apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
        if (!apiKey) return baseMessage;
        const ai = new GoogleGenAI({ apiKey });
        const prompt = `Reescreva sutilmente esta mensagem de WhatsApp em PT-BR (tom: ${aiCfg.tone || 'natural'}) para soar única e humana, mantendo 100% das informações, nomes, valores e links. ${aiCfg.instructions ? `Instrução: ${aiCfg.instructions}` : ''}\nRetorne APENAS a mensagem pronta.\n\n${baseMessage}`;
        const result = await Promise.race([
            ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: prompt, config: { temperature: 0.75 } }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000))
        ]);
        const out = result?.text?.trim();
        return out && out.length > 5 ? out : baseMessage;
    } catch (err) {
        console.warn(`⚠️ [CAMPAIGN WORKER] Reescrita IA fallback (usando template original): ${err.message}`);
        return baseMessage;
    }
};

// O Worker processa os jobs da fila 'campaign-sender' (1 por vez para anti-ban rigoroso)
const worker = connection ? new Worker('campaign-sender', async (job) => {
    const {
        campaignId,
        campaignLeadRowId,
        campaignName,
        companyId,
        leadId,
        phone,
        leadName,
        variables = {},
        variant = 'A',
        sequenceIndex = 0,
        messageTemplate,
        media = null,
        enableAiFollowup: jobAiFollowup,
        followupAgentId: jobAgentId,
        aiWindowDays: jobWindowDays
    } = job.data;

    try {
        // 1. Obter estado atual da Campanha
        const { data: campaign } = await supabase
            .from('campaigns')
            .select('status, ai_active, execution_mode, warmup_config, stats, enable_ai_followup, followup_agent_id, ai_window_days, cadence_config, sequence_blocks')
            .eq('id', campaignId)
            .single();

        if (!campaign) return;
        if (campaign.status === 'cancelled' || campaign.status === 'stopped' || campaign.status === 'completed' || campaign.ai_active === false) {
            // Descarte silencioso de campanhas encerradas/paradas/canceladas
            return;
        }

        // Verifica Lista de Cancelados (Opt-Out) antes de disparar
        const optedOut = await campaignOptoutService.getActiveOptout(companyId, phone, { campaignId });
        if (optedOut) {
            if (campaignLeadRowId) {
                await supabase.from('campaign_leads')
                    .update({ status: 'failed', error_log: 'Lead na Lista de Cancelados (Opt-Out)' })
                    .eq('id', campaignLeadRowId);
            }
            await updateCampaignStats(campaignId, 'failed').catch(() => {});
            const { count: pendingAfterOptout } = await supabase
                .from('campaign_leads')
                .select('id', { count: 'exact', head: true })
                .eq('campaign_id', campaignId)
                .eq('status', 'pending');
            if (pendingAfterOptout === 0) {
                await supabase.from('campaigns')
                    .update({ status: 'completed', updated_at: new Date() })
                    .eq('id', campaignId)
                    .eq('company_id', companyId);
            }
            return;
        }
        if (campaign.status === 'paused') {
            // Silencioso: apenas reagenda internamente sem gerar spam nos logs do Render
            await campaignQueue.add(`camp_${campaignId}_resume_${Date.now()}`, job.data, {
                delay: 180_000,
                removeOnComplete: true,
                removeOnFail: { count: 500 }
            });
            return;
        }
        if (campaign.status === 'scheduled') {
            await supabase.from('campaigns').update({ status: 'processing', updated_at: new Date() }).eq('id', campaignId).eq('company_id', companyId);
        }

        const cfg = campaign.warmup_config || {};
        const antiBan = cfg.antiBan || cfg;
        const scheduleWindow = cfg.scheduleWindow || null;
        const aiPersonalization = cfg.aiPersonalization || null;

        // 2. Respeitar Janela de Horário & Dias Permitidos
        const windowDelayMs = getDelayUntilWindowOpenMs(scheduleWindow);
        if (windowDelayMs > 0) {
            console.log(`🕒 [WORKER] Fora da janela permitida. Reagendando ${phone} em ${Math.round(windowDelayMs / 60000)} min.`);
            await campaignQueue.add(`camp_${campaignId}_win_${Date.now()}`, job.data, {
                delay: windowDelayMs,
                removeOnComplete: true,
                removeOnFail: { count: 500 }
            });
            return;
        }

        // 3. Limite Diário por Empresa (Redis — data local BRT para não resetar às 21h)
        const dailyLimit = Number(antiBan.daily_limit || 0);
        if (dailyLimit > 0 && connection.status === 'ready') {
            const tz = scheduleWindow?.timezone || 'America/Sao_Paulo';
            const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
            const dailyKey = `camp:daily:${companyId}:${todayStr}`;
            const sentToday = Number(await connection.get(dailyKey) || 0);
            if (sentToday >= dailyLimit) {
                console.log(`🛡️ [WORKER] Limite diário (${dailyLimit}) atingido. Reagendando ${phone} para amanhã.`);
                await campaignQueue.add(`camp_${campaignId}_day_${Date.now()}`, job.data, {
                    delay: 12 * 60 * 60 * 1000,
                    removeOnComplete: true,
                    removeOnFail: { count: 500 }
                });
                return;
            }
        }

        console.log(`📤 [WORKER] Enviando [${variant}] para ${phone} (Campanha: "${campaignName}" | #${sequenceIndex + 1})`);

        // 4. Sessão WhatsApp
        const sessionId = cfg.sessionId || await getSessionId(companyId);
        if (!sessionId) throw new Error("Sem conexão WhatsApp ativa para esta empresa.");

        // 5. Renderiza Spintax + Variáveis Dinâmicas ({{saudacao}}, {{primeiro_nome}}, etc.)
        let finalMessage = renderCampaignMessage(messageTemplate, { name: leadName, phone, variables }, scheduleWindow?.timezone);
        if (aiPersonalization?.enabled && finalMessage) {
            finalMessage = await personalizeWithAI(companyId, finalMessage, aiPersonalization);
        }

        // 6. Delay Anti-Ban Humanizado + Pausa de Lote
        const isWarmup = campaign.execution_mode === 'warmup';
        const minWait = Math.max(10, Number(antiBan.min_delay || (isWarmup ? 45 : 20)));
        const maxWait = Math.max(minWait + 5, Number(antiBan.max_delay || (isWarmup ? 120 : 55)));
        const waitMs = Math.floor(Math.random() * (maxWait - minWait + 1) + minWait) * 1000;

        const batchSize = Number(antiBan.batch_size || 0);
        const batchPauseMin = Number(antiBan.batch_pause_minutes || 0);
        if (batchSize > 0 && batchPauseMin > 0 && sequenceIndex > 0 && sequenceIndex % batchSize === 0) {
            const pauseMs = Math.min(batchPauseMin * 60 * 1000, 15 * 60 * 1000);
            console.log(`☕ [WORKER] Pausa de lote (#${sequenceIndex}): aguardando ${Math.round(pauseMs / 1000)}s...`);
            await delay(pauseMs);
        } else {
            console.log(`⏳ [WORKER] Anti-Ban: aguardando ${(waitMs / 1000).toFixed(1)}s antes de enviar para ${phone}...`);
            await delay(waitMs);
        }

        // 7. Envio real via Baileys v7 (texto ou mídia rica com suporte a .html e instrução curta em fonte pequena)
        const activeMedia = media || cfg.media || null;
        if (activeMedia?.url) {
            const tinyInst = activeMedia.instruction ? formatTinyInstruction(activeMedia.instruction) : '';
            const baseCaption = finalMessage || activeMedia.caption || '';
            const composedCaption = activeMedia.type === 'ptt_live'
                ? ''
                : [tinyInst, baseCaption].filter(Boolean).join('\n\n');

            await sendMessage({
                sessionId,
                companyId,
                to: phone,
                type: activeMedia.type || 'image',
                url: activeMedia.url,
                caption: composedCaption,
                fileName: activeMedia.fileName || undefined,
                mimetype: activeMedia.mimetype || undefined,
                ptt: activeMedia.type === 'ptt_live',
                simulateRecordingSeconds: activeMedia.type === 'ptt_live' ? (Number(activeMedia.simulateRecordingSeconds) || 6) : undefined,
                origin: 'campaign',
                timingConfig: { min_delay_seconds: 2, max_delay_seconds: 6 }
            });
            if (activeMedia.type === 'ptt_live' && (tinyInst || finalMessage)) {
                await delay(2500);
                const pttFollowText = [tinyInst, finalMessage].filter(Boolean).join('\n\n');
                await sendMessage({
                    sessionId,
                    companyId,
                    to: phone,
                    type: 'text',
                    content: pttFollowText,
                    origin: 'campaign'
                });
            }
        } else if (finalMessage) {
            await sendMessage({
                sessionId,
                companyId,
                to: phone,
                type: 'text',
                content: finalMessage,
                origin: 'campaign',
                timingConfig: {
                    min_delay_seconds: antiBan.simulate_typing === false ? 0 : 2,
                    max_delay_seconds: antiBan.simulate_typing === false ? 0 : 6,
                    skip_presence: antiBan.simulate_typing === false
                }
            });
        }

        // 7.1 Envio de blocos adicionais (+) na sequência do disparo inicial
        const seqBlocks = Array.isArray(campaign.sequence_blocks) ? campaign.sequence_blocks : [];
        if (seqBlocks.length > 0) {
            await delay(2000);
            await campaignOptoutService.sendCampaignSequenceBlocks({
                sessionId,
                companyId,
                to: phone,
                blocks: seqBlocks,
                renderTextFn: (raw) => renderCampaignMessage(raw, { name: leadName, phone, variables }, scheduleWindow?.timezone),
                origin: 'campaign',
                skipPresence: antiBan.simulate_typing === false
            });
        }

        // Incrementa contador diário no Redis
        if (dailyLimit > 0 && connection.status === 'ready') {
            const todayStr = new Date().toISOString().slice(0, 10);
            const dailyKey = `camp:daily:${companyId}:${todayStr}`;
            await connection.incr(dailyKey);
            await connection.expire(dailyKey, 86400 * 2);
        }

        // 8. Passe de Autorização IA (Follow-up)
        const enableAiFollowup = Boolean(campaign.enable_ai_followup ?? jobAiFollowup ?? false);
        const followupAgentId = campaign.followup_agent_id || jobAgentId || null;
        const aiWindowDays = Math.max(1, Math.min(Number(campaign.ai_window_days ?? jobWindowDays ?? 7), 90));

        // 🎯 [LEAD TRACKER O(1)] Registra dossiê completo do lead + campanha + oferta + agente + instância
        // para identificação instantânea (<1ms) assim que o lead responder no Baileys!
        leadTracker.upsertLeadContext(companyId, {
            lead_id: leadId || null,
            lead_name: leadName || null,
            phone,
            jid: `${String(phone).replace(/\D/g, '')}@s.whatsapp.net`,
            session_id: sessionId,
            campaign_id: campaignId,
            campaign_name: campaignName || 'Campanha',
            agent_id: followupAgentId,
            ai_authorized: enableAiFollowup,
            source: 'campaign',
            offer_context: finalMessage || activeMedia?.caption || ''
        });

        if (enableAiFollowup) {
            // TTL longo (365 dias): a IA continua respondendo indefinidamente enquanto campaigns.ai_active === true (luz verde)
            // Só para quando o usuário clicar explicitamente em STOP (encerrar campanha).
            await Promise.all([
                aiStateStore.authorizeLead(companyId, phone, {
                    source: 'campaign',
                    campaignId,
                    campaignName: campaignName || 'Campanha',
                    agentId: followupAgentId,
                    offerContext: finalMessage || activeMedia?.caption || '',
                    ttlSeconds: 365 * 86400
                }),
                aiStateStore.resumeAI(companyId, phone),
                aiStateStore.appendSessionTurn(companyId, phone, 'model', finalMessage || `[Mídia: ${activeMedia?.type}]`)
            ]);
        }

        // 8.1 📆 MATRÍCULA AUTOMÁTICA EM CADÊNCIA MULTI-DIAS (Dia 2, Dia 4, Dia 6, Dia 7...)
        const cadenceCfg = campaign.cadence_config || job.data?.cadenceConfig;
        if (cadenceCfg?.enabled && Array.isArray(cadenceCfg.steps) && cadenceCfg.steps.length > 0) {
            const firstFollowup = cadenceCfg.steps[0];
            const firstOffsetDays = Math.max(1, Number(firstFollowup.day_offset) || 2);
            const fullSteps = [
                { day_offset: 0, label: 'Dia 0 (Envio Inicial)', message: finalMessage || '' },
                ...cadenceCfg.steps
            ];
            const nowMs = Date.now();
            const nextSendAt = new Date(nowMs + firstOffsetDays * 24 * 60 * 60 * 1000).toISOString();
            const cleanCadencePhone = String(phone).replace(/\D/g, '');

            // Encerra matrículas antigas ativas do mesmo lead nesta campanha (evita duplicidade em recorrências)
            supabase.from('campaign_cadence_enrollments')
                .update({ status: 'completed', next_send_at: null, updated_at: new Date(nowMs).toISOString() })
                .eq('campaign_id', campaignId)
                .eq('phone', cleanCadencePhone)
                .eq('status', 'active')
                .then(() => supabase.from('campaign_cadence_enrollments')
                    .insert({
                        company_id: companyId,
                        campaign_id: campaignId,
                        lead_id: leadId || null,
                        session_id: sessionId,
                        phone: cleanCadencePhone,
                        lead_name: leadName || '',
                        variables: variables || {},
                        cadence_steps: fullSteps,
                        current_step_index: 1,
                        status: 'active',
                        last_sent_at: new Date(nowMs).toISOString(),
                        next_send_at: nextSendAt
                    }))
                .then((res) => {
                    const enrErr = res?.error;
                    if (enrErr && !String(enrErr.message || '').includes('does not exist')) {
                        console.warn(`⚠️ [CADENCE] Erro ao matricular ${phone}: ${enrErr.message}`);
                    }
                })
                .catch(() => {});
        }

        // 9. Atualiza campaign_leads + stats (incluindo métricas A/B)
        if (campaignLeadRowId) {
            await supabase.from('campaign_leads')
                .update({ status: 'sent', sent_at: new Date() })
                .eq('id', campaignLeadRowId);
        } else if (leadId) {
            await supabase.from('campaign_leads')
                .update({ status: 'sent', sent_at: new Date() })
                .eq('campaign_id', campaignId)
                .eq('lead_id', leadId);
        }

        await updateCampaignStats(campaignId, 'sent');

        // Re-lê stats após o RPC para não sobrescrever contadores atualizados atomicamente
        const { data: freshCamp } = await supabase
            .from('campaigns')
            .select('stats')
            .eq('id', campaignId)
            .maybeSingle();
        const freshStats = freshCamp?.stats || campaign.stats || {};
        const ab = freshStats.ab || { a_sent: 0, b_sent: 0, a_failed: 0, b_failed: 0 };
        if (variant === 'B') ab.b_sent = (ab.b_sent || 0) + 1;
        else ab.a_sent = (ab.a_sent || 0) + 1;
        await supabase.from('campaigns').update({ stats: { ...freshStats, ab } }).eq('id', campaignId);

        if (leadId) {
            await supabase.from('lead_activities').insert({
                company_id: companyId,
                lead_id: leadId,
                type: 'log',
                content: `📢 Disparo Rápido (${variant}): "${campaignName || 'Campanha'}"`,
                created_at: new Date()
            });
        }

        // 10. Verifica conclusão da campanha
        const { count: pendingCount } = await supabase
            .from('campaign_leads')
            .select('id', { count: 'exact', head: true })
            .eq('campaign_id', campaignId)
            .eq('status', 'pending');

        if (pendingCount === 0) {
            await supabase.from('campaigns')
                .update({ status: 'completed', updated_at: new Date() })
                .eq('id', campaignId)
                .eq('company_id', companyId);
            console.log(`🏁 [WORKER] Campanha ${campaignId} finalizada (status=completed).`);
        }

    } catch (error) {
        console.error(`❌ [WORKER] Falha para ${phone}:`, error.message);

        if (campaignLeadRowId) {
            await supabase.from('campaign_leads')
                .update({ status: 'failed', error_log: error.message })
                .eq('id', campaignLeadRowId);
        } else if (leadId) {
            await supabase.from('campaign_leads')
                .update({ status: 'failed', error_log: error.message })
                .eq('campaign_id', campaignId)
                .eq('lead_id', leadId);
        }

        await updateCampaignStats(campaignId, 'failed');

        // Atualiza também contadores A/B de falha para manter consistência com stats.failed
        try {
            const { data: freshCamp } = await supabase
                .from('campaigns')
                .select('stats')
                .eq('id', campaignId)
                .maybeSingle();
            const freshStats = freshCamp?.stats || {};
            const ab = freshStats.ab || { a_sent: 0, b_sent: 0, a_failed: 0, b_failed: 0 };
            if (variant === 'B') ab.b_failed = (ab.b_failed || 0) + 1;
            else ab.a_failed = (ab.a_failed || 0) + 1;
            await supabase.from('campaigns').update({ stats: { ...freshStats, ab } }).eq('id', campaignId);
        } catch {}

        const { count: pendingCount } = await supabase
            .from('campaign_leads')
            .select('id', { count: 'exact', head: true })
            .eq('campaign_id', campaignId)
            .eq('status', 'pending');

        if (pendingCount === 0) {
            await supabase.from('campaigns')
                .update({ status: 'completed', updated_at: new Date() })
                .eq('id', campaignId)
                .eq('company_id', companyId);
        }

        throw error;
    }

}, {
    connection,
    concurrency: 1, // SERIAL: estritamente 1 por vez para proteção máxima
    limiter: {
        max: 5,
        duration: 10000
    }
}) : null;

let lastCampaignWorkerErrLog = 0;

if (worker) {
    worker.on('failed', (job, err) => {
        const msg = err?.message || String(err);
        if (msg.includes('Missing key for job') || msg.includes('could not renew lock')) {
            const now = Date.now();
            if (now - lastCampaignWorkerErrLog > 30000) {
                lastCampaignWorkerErrLog = now;
                console.warn(`[WARN] [CAMPAIGN WORKER] Instabilidade transitória de lock/Redis (job ${job?.id}): ${msg}`);
            }
            return;
        }
        console.error(`[ERROR] [CAMPAIGN WORKER] Job ${job?.id} falhou: ${msg}`);
    });

    worker.on('error', (err) => {
        const now = Date.now();
        if (now - lastCampaignWorkerErrLog > 30000) {
            lastCampaignWorkerErrLog = now;
            const msg = err?.message || String(err);
            const level = (msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT')) ? 'CRITICAL' : 'WARN';
            console.error(`[${level}] [CAMPAIGN WORKER] Erro interno do Worker: ${msg}`);
        }
    });
}
