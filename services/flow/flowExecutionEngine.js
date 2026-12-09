import { Queue, Worker } from 'bullmq';
import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import { resolveSpintax } from '../../utils/spintax.js';
import getRedisClient from '../redisClient.js';
import { whatsappGateway } from '../gateway/whatsappGateway.js';
import { getSessionId } from '../../controllers/whatsappController.js';
import { aiStateStore } from '../ai/aiStateStore.js';
import { leadTracker } from '../tracking/leadTracker.js';
import { campaignOptoutService } from '../campaigns/campaignOptoutService.js';
import { formatTinyInstruction } from '../../utils/tinyFont.js';
import { Logger } from '../../utils/logger.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const MAX_STEPS_PER_RUN = 100;
const OPT_OUT_REGEX = /^(sair|parar|pare|cancelar|descadastrar|n[aã]o\s+quero\s+mais|stop|remover)$/i;

const redisConnection = getRedisClient();
export const flowQueue = redisConnection
    ? new Queue('flow_execution_queue', { connection: redisConnection })
    : null;

if (flowQueue && typeof flowQueue.on === 'function') {
    let lastFlowQueueErr = 0;
    flowQueue.on('error', (err) => {
        const now = Date.now();
        if (now - lastFlowQueueErr > 30000) {
            lastFlowQueueErr = now;
            console.error(`[CRITICAL] [FLOW QUEUE] Erro na fila: ${err?.message || err}`);
        }
    });
}

// Registro extensível de executores para nós avançados (Etapa 4: ai_agent, drive_catalog, multi_links, sales_round_robin, etc.)
const customNodeExecutors = new Map();
export const registerNodeExecutor = (nodeType, executorFn) => {
    customNodeExecutors.set(nodeType, executorFn);
};

// =============================================================================
// HELPERS DE TEMPLATE, HORÁRIO E GRAFO
// =============================================================================

export const renderTemplate = (rawText, ctx = {}) => {
    if (!rawText) return '';
    let out = String(rawText);
    try {
        out = resolveSpintax(out);
    } catch {}

    const firstName = ctx.lead_name ? String(ctx.lead_name).trim().split(/\s+/)[0] : 'Cliente';
    let saudacao = 'Olá';
    try {
        const hr = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(new Date()));
        saudacao = hr >= 5 && hr < 12 ? 'Bom dia' : hr >= 12 && hr < 18 ? 'Boa tarde' : 'Boa noite';
    } catch {}
    const vars = {
        nome: firstName,
        name: firstName,
        nome_completo: ctx.lead_name || 'Cliente',
        phone: ctx.phone || '',
        lead_phone: ctx.phone || '',
        lead_name: ctx.lead_name || 'Cliente',
        empresa: ctx.company_name || '',
        campaign_name: ctx.campaign_name || '',
        saudacao,
        saudacao_lower: saudacao.toLowerCase(),
        greeting: saudacao,
        last_reply: ctx.last_reply || '',
        last_button_id: ctx.last_button_id || '',
        summary: ctx.summary || ctx.last_reply || 'Lead qualificado pela campanha.'
    };

    return out.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
        const val = vars[key] ?? ctx[key];
        return val !== undefined && val !== null ? String(val) : '';
    });
};

const getNextAllowedWindowDelayMs = (windowData = {}) => {
    const days = Array.isArray(windowData.days_of_week) && windowData.days_of_week.length > 0
        ? windowData.days_of_week
        : [1, 2, 3, 4, 5];
    const startStr = windowData.start_hour || '08:00';
    const endStr = windowData.end_hour || '20:00';
    const tz = windowData.timezone || 'America/Sao_Paulo';

    try {
        const now = new Date();
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            weekday: 'short',
            hour: 'numeric',
            minute: 'numeric',
            hour12: false
        }).formatToParts(now);

        const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const curDay = dayMap[parts.find(p => p.type === 'weekday')?.value] ?? now.getDay();
        const rawH = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
        const curH = rawH === 24 ? 0 : rawH;
        const curM = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
        const curTotalMin = curH * 60 + curM;

        const [sH, sM] = startStr.split(':').map(n => parseInt(n, 10) || 0);
        const [eH, eM] = endStr.split(':').map(n => parseInt(n, 10) || 0);
        const startMin = sH * 60 + sM;
        const endMin = eH * 60 + eM;

        if (days.includes(curDay) && curTotalMin >= startMin && curTotalMin < endMin) {
            return 0; // Liberado agora
        }

        // Calcula quantos dias/minutos até a próxima janela válida
        for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
            const candidateDay = (curDay + offsetDays) % 7;
            if (!days.includes(candidateDay)) continue;
            if (offsetDays === 0 && curTotalMin < startMin) {
                return (startMin - curTotalMin) * 60 * 1000;
            }
            if (offsetDays > 0) {
                const minsUntilMidnight = (24 * 60) - curTotalMin;
                const totalMins = minsUntilMidnight + ((offsetDays - 1) * 24 * 60) + startMin;
                return Math.max(totalMins * 60 * 1000, 60_000);
            }
        }
    } catch (e) {
        console.warn('⚠️ [FLOW] Erro ao calcular janela de horário:', e.message);
    }
    return 0;
};

const findNextEdges = (edges, nodeId, branchHandle = null) => {
    const outgoing = (edges || []).filter(e => e.source === nodeId);
    if (outgoing.length === 0) return [];
    if (!branchHandle) return outgoing;
    const exact = outgoing.filter(e => e.sourceHandle === branchHandle);
    if (exact.length > 0) return exact;
    // Fallback para arestas sem sourceHandle definido (ex: nós de saída única)
    return outgoing.filter(e => !e.sourceHandle || e.sourceHandle === 'out');
};

const waitingRedisKey = (companyId, contactKey) => `flow:waiting:${companyId}:${contactKey}`;

const setWaitingPointer = async (companyId, contactKey, payload, ttlSeconds = 86400) => {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        await redis.set(waitingRedisKey(companyId, contactKey), JSON.stringify(payload), 'EX', Math.max(60, ttlSeconds));
    }
};

const clearWaitingPointer = async (companyId, contactKey) => {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        await redis.del(waitingRedisKey(companyId, contactKey));
    }
};

const enqueueFlowStep = async ({ runId, flowId, companyId, nodeId, stepCount, delayMs = 0, isTimeout = false }) => {
    const safeDelay = Math.max(0, Math.floor(delayMs));
    const jobPayload = { runId, flowId, companyId, nodeId, stepCount, isTimeout };

    if (flowQueue && redisConnection && redisConnection.status === 'ready') {
        // BullMQ v5: jobId NUNCA pode conter ':'
        const safeNode = String(nodeId).replace(/[^a-zA-Z0-9_-]/g, '_');
        const jobId = `flow_${runId}_${safeNode}_${stepCount}_${isTimeout ? 'to' : 'go'}_${Date.now()}`;
        await flowQueue.add('execute_node', jobPayload, {
            delay: safeDelay,
            attempts: 3,
            backoff: { type: 'exponential', delay: 10000 },
            removeOnComplete: true,
            removeOnFail: { count: 200 },
            jobId
        });
    } else {
        setTimeout(() => {
            executeFlowNode(jobPayload).catch(err =>
                console.error('❌ [FLOW RAM FALLBACK] Erro:', err.message)
            );
        }, Math.min(safeDelay, 2_147_483_647));
    }
};

const logStep = async ({ companyId, flowId, runId, nodeId, nodeType, status, branchTaken, durationMs, payloadSummary, errorMessage }) => {
    try {
        await supabase.from('campaign_flow_step_logs').insert({
            company_id: companyId,
            flow_id: flowId,
            run_id: runId,
            node_id: nodeId,
            node_type: nodeType,
            status,
            branch_taken: branchTaken || null,
            duration_ms: durationMs ?? null,
            payload_summary: payloadSummary || {},
            error_message: errorMessage || null
        });
    } catch {}
};

// =============================================================================
// EXECUTOR DE NÓS CORE
// =============================================================================

const executeDispatchBlocks = async ({ node, flow, run, sessionId }) => {
    const blocks = Array.isArray(node.data?.blocks) && node.data.blocks.length > 0
        ? node.data.blocks
        : (node.data?.content ? [{ id: 'default', type: 'text', content: node.data.content }] : []);

    const ctx = {
        ...run.context,
        lead_name: run.lead_name,
        phone: run.phone,
        campaign_name: flow.name
    };

    const antiBan = flow.anti_ban_config || {};
    const dailyLimit = Math.max(1, Number(antiBan.daily_limit || 200));
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        // Usa data local BRT (evita reset às 21h) e não incrementa stepCount ao aguardar próximo dia
        const tz = antiBan.timezone || 'America/Sao_Paulo';
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
        const dailyKey = `flow:daily:${run.company_id}:${flow.id}:${today}`;
        const currentToday = Number(await redis.get(dailyKey) || 0);
        if (currentToday >= dailyLimit) {
            const tomorrowMs = getNextAllowedWindowDelayMs({ days_of_week: [0, 1, 2, 3, 4, 5, 6], start_hour: '08:30', end_hour: '08:31' });
            const delayNextDay = Math.max(tomorrowMs, 6 * 3600 * 1000);
            await supabase.from('campaign_flow_runs').update({
                status: 'waiting_delay',
                resume_at: new Date(Date.now() + delayNextDay)
            }).eq('id', run.id);
            await enqueueFlowStep({ runId: run.id, flowId: flow.id, companyId: run.company_id, nodeId: node.id, stepCount: run.step_count || 1, delayMs: delayNextDay });
            return { waiting: true, summary: { daily_limit_reached: dailyLimit } };
        }
        const countToday = await redis.incr(dailyKey);
        if (countToday === 1) await redis.expire(dailyKey, 90000);
    }

    const timingConfig = {
        min_delay_seconds: Number(antiBan.min_delay_seconds || 10),
        max_delay_seconds: Number(antiBan.max_delay_seconds || 30)
    };

    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        const renderedContent = renderTemplate(b.content, ctx);
        const renderedCaption = renderTemplate(b.caption, ctx);
        const tinyInst = b.instruction ? formatTinyInstruction(b.instruction) : '';
        const finalCaption = [tinyInst, renderedCaption].filter(Boolean).join('\n\n');
        const rawType = String(b.type || 'text').toLowerCase();
        const normalizedType = ['html', 'file', 'pdf'].includes(rawType) ? 'document' : rawType;

        if (normalizedType === 'reaction') {
            if (node.data?.enable_reactions !== false && run.context?.last_message_id && b.reactionEmoji) {
                await whatsappGateway.react(sessionId, run.contact_jid, run.context.last_message_id, b.reactionEmoji);
            }
            continue;
        }

        await whatsappGateway.send({
            sessionId,
            companyId: run.company_id,
            to: run.contact_jid,
            type: normalizedType,
            content: renderedContent,
            url: b.url,
            caption: finalCaption,
            fileName: b.fileName,
            mimetype: b.mimetype,
            ptt: normalizedType === 'ptt_live' || normalizedType === 'audio',
            driveFileId: b.driveFileId,
            viewOnce: Boolean(b.viewOnce),
            simulateRecordingSeconds: b.simulateRecordingSeconds || null,
            headerTitle: renderTemplate(b.headerTitle, ctx),
            footer: renderTemplate(b.footer, ctx),
            fallbackMode: b.fallbackMode || 'auto',
            buttons: b.buttons,
            list: b.list,
            carousel: b.carousel,
            album: b.album,
            poll: b.poll,
            location: b.location,
            contact: b.contact,
            timingConfig,
            origin: 'campaign'
        });

        if (renderedContent) {
            await aiStateStore.appendSessionTurn(run.company_id, run.contact_jid, 'model', renderedContent);
        }

        if (b.delayAfterSeconds && Number(b.delayAfterSeconds) > 0 && i < blocks.length - 1) {
            await new Promise(r => setTimeout(r, Math.min(Number(b.delayAfterSeconds) * 1000, 30000)));
        }
    }

    // 🎯 Registra lead no LeadTracker + autoriza IA (TTL 365d) para que o Sentinel identifique o Fluxo Visual,
    // seus ai_materials, optout_config e estado ai_active quando o lead responder fora de waiting_reply!
    const cleanPhone = String(run.phone || run.contact_jid || '').split('@')[0].replace(/\D/g, '');
    if (cleanPhone && flow.ai_active !== false) {
        const firstText = renderTemplate(blocks.find(b => b?.content || b?.caption)?.content || blocks.find(b => b?.caption)?.caption || '', ctx);
        leadTracker.upsertLeadContext(run.company_id, {
            lead_id: run.lead_id || null,
            lead_name: run.lead_name || null,
            phone: cleanPhone,
            jid: run.contact_jid,
            session_id: sessionId,
            campaign_id: flow.id,
            campaign_name: flow.name || 'Fluxo Visual',
            ai_authorized: true,
            source: 'flow',
            offer_context: firstText
        });
        await aiStateStore.authorizeLead(run.company_id, cleanPhone, {
            source: 'flow',
            campaignId: flow.id,
            campaignName: flow.name || 'Fluxo Visual',
            offerContext: firstText,
            ttlSeconds: 365 * 86400
        }).catch(() => {});
    }

    return { nextBranch: 'out', summary: { blocks_sent: blocks.length } };
};

const evaluateConditionRouter = async ({ node, run }) => {
    const routes = Array.isArray(node.data?.routes) ? node.data.routes : [];
    const lastReply = String(run.context?.last_reply || '').toLowerCase().trim();
    const lastBtnId = String(run.context?.last_button_id || '').toLowerCase().trim();

    let leadData = null;
    const needsLead = routes.some(r => r.match_type === 'lead_tag' || r.match_type === 'pipeline_stage');
    if (needsLead && run.lead_id) {
        const { data } = await supabase
            .from('leads')
            .select('tags, pipeline_stage_id')
            .eq('id', run.lead_id)
            .eq('company_id', run.company_id)
            .maybeSingle();
        leadData = data;
    }

    for (const route of routes) {
        const val = String(route.value || '').toLowerCase().trim();
        if (route.match_type === 'button_id' && val && (lastBtnId === val || lastReply === val)) {
            return { nextBranch: route.id, summary: { matched: route.label || route.id } };
        }
        if (route.match_type === 'keyword_contains' && val) {
            const kws = val.split(',').map(k => k.trim()).filter(Boolean);
            if (kws.some(k => lastReply.includes(k))) {
                return { nextBranch: route.id, summary: { matched: route.label || route.id } };
            }
        }
        if (route.match_type === 'lead_tag' && val && Array.isArray(leadData?.tags)) {
            if (leadData.tags.some(t => String(t).toLowerCase() === val)) {
                return { nextBranch: route.id, summary: { matched: route.label || route.id } };
            }
        }
        if (route.match_type === 'pipeline_stage' && val && leadData?.pipeline_stage_id === route.value) {
            return { nextBranch: route.id, summary: { matched: route.label || route.id } };
        }
        if (route.match_type === 'always_else') {
            return { nextBranch: route.id, summary: { matched: 'else' } };
        }
    }

    // Classificação real por Intenção IA (ai_intent) via Gemini Flash Lite
    const aiIntentRoutes = routes.filter(r => r.match_type === 'ai_intent' && (r.value || r.label));
    if (aiIntentRoutes.length > 0 && lastReply) {
        try {
            const cfg = await aiStateStore.getCompanyAIConfig(run.company_id);
            const apiKey = (cfg?.aiConfig?.apiKey || process.env.API_KEY || process.env.GEMINI_API_KEY || '').trim();
            if (apiKey.length >= 10) {
                const ai = new GoogleGenAI({ apiKey });
                const listStr = aiIntentRoutes.map((r, i) => `${i}: ${r.label} (${r.value || r.label})`).join('\n');
                const res = await ai.models.generateContent({
                    model: 'gemini-3.5-flash-lite',
                    contents: `Mensagem do cliente: "${lastReply}"\nEscolha o índice que melhor descreve a intenção do cliente ou responda NONE.\n${listStr}\nResponda APENAS o número do índice ou NONE.`,
                    config: { temperature: 0.1 }
                });
                const idxMatch = String(res.text || '').trim().match(/^\d+$/);
                if (idxMatch) {
                    const picked = aiIntentRoutes[Number(idxMatch[0])];
                    if (picked) {
                        return { nextBranch: picked.id, summary: { matched: `ai_intent:${picked.label}` } };
                    }
                }
            }
        } catch {}
    }

    return { nextBranch: 'else', summary: { matched: 'else_default' } };
};

const executeCrmAction = async ({ node, run }) => {
    if (!run.lead_id) return { nextBranch: 'out', summary: { skipped: 'no_lead_id' } };
    const actionType = node.data?.crm_action_type;

    if (actionType === 'move_stage' && node.data?.crm_stage_id) {
        await supabase.from('leads')
            .update({ pipeline_stage_id: node.data.crm_stage_id, updated_at: new Date() })
            .eq('id', run.lead_id)
            .eq('company_id', run.company_id);
    } else if (actionType === 'add_tags' && Array.isArray(node.data?.crm_tags)) {
        const { data: lead } = await supabase.from('leads').select('tags').eq('id', run.lead_id).eq('company_id', run.company_id).maybeSingle();
        const merged = Array.from(new Set([...(lead?.tags || []), ...node.data.crm_tags]));
        await supabase.from('leads').update({ tags: merged, updated_at: new Date() }).eq('id', run.lead_id).eq('company_id', run.company_id);
    } else if (actionType === 'remove_tags' && Array.isArray(node.data?.crm_tags)) {
        const { data: lead } = await supabase.from('leads').select('tags').eq('id', run.lead_id).eq('company_id', run.company_id).maybeSingle();
        const toRemove = new Set(node.data.crm_tags);
        const filtered = (lead?.tags || []).filter(t => !toRemove.has(t));
        await supabase.from('leads').update({ tags: filtered, updated_at: new Date() }).eq('id', run.lead_id).eq('company_id', run.company_id);
    } else if (actionType === 'add_note' && node.data?.crm_note) {
        await supabase.from('lead_activities').insert({
            company_id: run.company_id,
            lead_id: run.lead_id,
            type: 'note',
            content: renderTemplate(node.data.crm_note, { ...run.context, lead_name: run.lead_name, phone: run.phone })
        });
    } else if (actionType === 'set_bot_status' && node.data?.crm_bot_status) {
        await supabase.from('leads')
            .update({ bot_status: node.data.crm_bot_status, updated_at: new Date() })
            .eq('id', run.lead_id)
            .eq('company_id', run.company_id);
        if (node.data.crm_bot_status !== 'active') {
            await aiStateStore.pauseAI(run.company_id, run.contact_jid, 'flow_crm_action');
        } else {
            await aiStateStore.resumeAI(run.company_id, run.contact_jid);
        }
    } else if (actionType === 'update_value' && node.data?.crm_value !== undefined) {
        await supabase.from('leads')
            .update({ value_potential: Number(node.data.crm_value) || 0, updated_at: new Date() })
            .eq('id', run.lead_id)
            .eq('company_id', run.company_id);
    }

    return { nextBranch: 'out', summary: { crm_action: actionType } };
};

const executeStopAndAlert = async ({ node, flow, run, sessionId }) => {
    const contactKey = aiStateStore.normalizeContactKey(run.contact_jid);
    await clearWaitingPointer(run.company_id, contactKey);

    if (node.data?.pause_ai !== false) {
        await aiStateStore.pauseAI(run.company_id, contactKey, 'flow_stop_and_alert');
    }

    await supabase.from('campaign_flow_runs').update({
        status: 'stopped',
        opt_out: Boolean(node.data?.mark_opt_out),
        completed_at: new Date()
    }).eq('id', run.id);

    if (node.data?.stop_scope === 'entire_campaign') {
        await supabase.from('campaign_flows').update({ status: 'paused' }).eq('id', flow.id).eq('company_id', run.company_id);
    }

    const alertPhones = Array.isArray(node.data?.alert_phones) ? node.data.alert_phones : [];
    const alertText = renderTemplate(
        node.data?.alert_message || `🚨 *ALERTA DE CAMPANHA (${flow.name})*\n\nLead: {{lead_name}} ({{phone}})\nÚltima msg: "{{last_reply}}"\nAção: Fluxo interrompido.`,
        { ...run.context, lead_name: run.lead_name, phone: run.phone, campaign_name: flow.name }
    );

    if (sessionId && alertPhones.length > 0) {
        for (const rawPhone of alertPhones) {
            const clean = String(rawPhone || '').replace(/\D/g, '');
            if (clean.length < 10) continue;
            await whatsappGateway.sendText({
                sessionId,
                companyId: run.company_id,
                to: clean,
                text: alertText,
                origin: 'system',
                timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, override_typing_time: 1000 }
            }).catch(() => {});
        }
    }

    return { stop: true, summary: { stopped_scope: node.data?.stop_scope || 'lead_only', alerted: alertPhones.length } };
};

// =============================================================================
// LOOP PRINCIPAL DE EXECUÇÃO DE UM NÓ DO GRAFO
// =============================================================================

export const executeFlowNode = async ({ runId, flowId, companyId, nodeId, stepCount = 0, isTimeout = false, isFinalAttempt = true }) => {
    const started = Date.now();

    const [{ data: run }, { data: flow }] = await Promise.all([
        supabase.from('campaign_flow_runs').select('*').eq('id', runId).eq('company_id', companyId).maybeSingle(),
        supabase.from('campaign_flows').select('*').eq('id', flowId).eq('company_id', companyId).maybeSingle()
    ]);

    if (!run || !flow) return;
    if (['completed', 'stopped', 'failed'].includes(run.status)) return;
    if (flow.status !== 'active' || flow.ai_active === false) return;
    if (run.opt_out) return;

    // 🚫 [OPT-OUT & AUDITORIA RETROATIVA] Impede que o fluxo continue enviando nós para leads na Lista de Cancelados
    const runPhoneCheck = String(run.phone || run.contact_jid || '').split('@')[0].replace(/\D/g, '');
    if (runPhoneCheck) {
        const activeOptout = await campaignOptoutService.getActiveOptout(companyId, runPhoneCheck, { flowId: flow.id }).catch(() => null);
        if (activeOptout) {
            await supabase.from('campaign_flow_runs').update({
                status: 'stopped',
                opt_out: true,
                last_error: 'lead_in_optout_list',
                completed_at: new Date()
            }).eq('id', run.id).eq('company_id', companyId);
            return;
        }
        const historyAudit = await campaignOptoutService.auditHistoryForRefusal(companyId, runPhoneCheck, {
            flowId: flow.id,
            leadId: run.lead_id || null,
            leadName: run.lead_name || null
        }).catch(() => ({ refused: false }));
        if (historyAudit?.refused) {
            await supabase.from('campaign_flow_runs').update({
                status: 'stopped',
                opt_out: true,
                last_error: 'history_refusal_detected',
                completed_at: new Date()
            }).eq('id', run.id).eq('company_id', companyId);
            return;
        }
    }

    if (stepCount >= MAX_STEPS_PER_RUN) {
        await supabase.from('campaign_flow_runs').update({
            status: 'stopped',
            last_error: 'MAX_STEPS_EXCEEDED (proteção anti-loop)',
            completed_at: new Date()
        }).eq('id', run.id).eq('company_id', companyId);
        return;
    }

    // Se este job era um timeout de `wait_delay` mas o lead já respondeu e avançou de nó, ignora!
    if (isTimeout && (run.current_node_id !== nodeId || run.status !== 'waiting_reply')) {
        return;
    }

    const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
    const edges = Array.isArray(flow.edges) ? flow.edges : [];
    const node = nodes.find(n => n.id === nodeId);

    if (!node || node.type === 'sticky_note') {
        await supabase.from('campaign_flow_runs').update({
            status: 'completed',
            completed_at: new Date()
        }).eq('id', run.id);
        return;
    }

    const sessionId = flow.session_id || await getSessionId(companyId);

    try {
        await supabase.from('campaign_flow_runs').update({
            current_node_id: node.id,
            status: 'running',
            step_count: stepCount + 1
        }).eq('id', run.id);

        let outcome = { nextBranch: 'out', summary: {} };

        // 1. Se este job é o disparo de TIMEOUT de um nó wait_delay ou ai_agent
        if (isTimeout && (node.type === 'wait_delay' || node.type === 'ai_agent')) {
            const contactKey = aiStateStore.normalizeContactKey(run.contact_jid);
            await clearWaitingPointer(companyId, contactKey);
            outcome = { nextBranch: 'timeout', summary: { reason: 'reply_timeout' } };
        }
        // 2. Executor customizado registrado (Etapa 4: ai_agent, drive_catalog, multi_links, sales_round_robin, schedule_meeting, human_handoff, webhook_http)
        else if (customNodeExecutors.has(node.type)) {
            const executor = customNodeExecutors.get(node.type);
            outcome = await executor({ node, flow, run, sessionId, renderTemplate, enqueueFlowStep, setWaitingPointer, clearWaitingPointer });
        }
        // 3. Executores Core (Etapa 3)
        else {
            switch (node.type) {
                case 'trigger':
                    outcome = { nextBranch: 'out', summary: { trigger: node.data?.trigger_source || 'manual' } };
                    break;

                case 'schedule_window': {
                    const waitMs = getNextAllowedWindowDelayMs(node.data);
                    if (waitMs > 0) {
                        const resumeAt = new Date(Date.now() + waitMs);
                        await supabase.from('campaign_flow_runs').update({
                            status: 'waiting_delay',
                            resume_at: resumeAt
                        }).eq('id', run.id);
                        await logStep({
                            companyId, flowId, runId, nodeId: node.id, nodeType: node.type,
                            status: 'waiting', durationMs: Date.now() - started,
                            payloadSummary: { resume_at: resumeAt.toISOString() }
                        });
                        await enqueueFlowStep({ runId, flowId, companyId, nodeId: node.id, stepCount: stepCount + 1, delayMs: waitMs });
                        return;
                    }
                    outcome = { nextBranch: 'out', summary: { window: 'open' } };
                    break;
                }

                case 'dispatch_message':
                    if (!sessionId) throw new Error('Nenhuma sessão WhatsApp conectada para disparar.');
                    outcome = await executeDispatchBlocks({ node, flow, run, sessionId });
                    break;

                case 'wait_delay': {
                    const mode = node.data?.wait_mode || 'fixed_delay';
                    if (mode === 'wait_reply') {
                        const timeoutHours = Math.max(0.05, Number(node.data?.timeout_hours || 24));
                        const timeoutMs = Math.floor(timeoutHours * 3600 * 1000);
                        const resumeAt = new Date(Date.now() + timeoutMs);
                        const contactKey = aiStateStore.normalizeContactKey(run.contact_jid);

                        await supabase.from('campaign_flow_runs').update({
                            status: 'waiting_reply',
                            resume_at: resumeAt
                        }).eq('id', run.id);

                        await setWaitingPointer(companyId, contactKey, {
                            runId: run.id,
                            flowId: flow.id,
                            nodeId: node.id,
                            nodeType: node.type,
                            stepCount: stepCount + 1
                        }, Math.ceil(timeoutMs / 1000) + 300);

                        await logStep({
                            companyId, flowId, runId, nodeId: node.id, nodeType: node.type,
                            status: 'waiting', durationMs: Date.now() - started,
                            payloadSummary: { mode: 'wait_reply', timeout_hours: timeoutHours }
                        });

                        await enqueueFlowStep({
                            runId, flowId, companyId, nodeId: node.id,
                            stepCount: stepCount + 1, delayMs: timeoutMs, isTimeout: true
                        });
                        return;
                    }

                    // fixed_delay ou next_business_hour
                    const amount = Math.max(1, Number(node.data?.delay_amount || 1));
                    const unit = node.data?.delay_unit || 'minutes';
                    const mult = unit === 'days' ? 86400000 : unit === 'hours' ? 3600000 : 60000;
                    const delayMs = mode === 'next_business_hour'
                        ? Math.max(getNextAllowedWindowDelayMs(node.data), 60_000)
                        : amount * mult;

                    const nextEdges = findNextEdges(edges, node.id, 'timeout');
                    if (nextEdges.length === 0) {
                        await supabase.from('campaign_flow_runs').update({ status: 'completed', completed_at: new Date() }).eq('id', run.id);
                        return;
                    }

                    const resumeAt = new Date(Date.now() + delayMs);
                    await supabase.from('campaign_flow_runs').update({ status: 'waiting_delay', resume_at: resumeAt }).eq('id', run.id).eq('company_id', companyId);
                    await logStep({
                        companyId, flowId, runId, nodeId: node.id, nodeType: node.type,
                        status: 'waiting', branchTaken: 'timeout', durationMs: Date.now() - started,
                        payloadSummary: { mode, delay_ms: delayMs }
                    });
                    // Avança exclusivamente pela 1ª aresta (sem fan-out concorrente no mesmo runId)
                    await enqueueFlowStep({ runId, flowId, companyId, nodeId: nextEdges[0].target, stepCount: stepCount + 1, delayMs });
                    return;
                }

                case 'condition_router':
                    outcome = await evaluateConditionRouter({ node, run });
                    break;

                case 'ab_split': {
                    const pctA = Math.min(99, Math.max(1, Number(node.data?.split_percent_a ?? 50)));
                    const chosen = Math.random() * 100 < pctA ? 'variant_a' : 'variant_b';
                    await supabase.from('campaign_flow_runs').update({ ab_variant: chosen }).eq('id', run.id).eq('company_id', companyId);
                    outcome = { nextBranch: chosen, summary: { variant: chosen, split_a: pctA } };
                    break;
                }

                case 'crm_action':
                    outcome = await executeCrmAction({ node, run });
                    break;

                case 'stop_and_alert':
                    outcome = await executeStopAndAlert({ node, flow, run, sessionId });
                    break;

                default:
                    outcome = { nextBranch: 'out', summary: { passthrough: node.type } };
            }
        }

        await logStep({
            companyId, flowId, runId, nodeId: node.id, nodeType: node.type,
            status: outcome.stop ? 'stopped' : (outcome.waiting ? 'waiting' : 'success'),
            branchTaken: outcome.nextBranch || null,
            durationMs: Date.now() - started,
            payloadSummary: outcome.summary || {}
        });

        if (outcome.stop || outcome.waiting) return;

        // Avança para o próximo nó (1 destino determinístico — sem fan-out concorrente)
        const nextEdges = findNextEdges(edges, node.id, outcome.nextBranch);
        if (nextEdges.length === 0) {
            await supabase.from('campaign_flow_runs').update({
                status: 'completed',
                completed_at: new Date()
            }).eq('id', run.id).eq('company_id', companyId);
            return;
        }

        await enqueueFlowStep({
            runId, flowId, companyId,
            nodeId: nextEdges[0].target,
            stepCount: stepCount + 1,
            delayMs: 500
        });
    } catch (err) {
        Logger.error('flow_engine', `Erro no nó ${node.id} (${node.type}) do fluxo ${flowId}`, { error: err.message, runId, isFinalAttempt }, companyId);
        await logStep({
            companyId, flowId, runId, nodeId: node.id, nodeType: node.type,
            status: 'failed', durationMs: Date.now() - started, errorMessage: err.message
        });
        // Só marca `status = 'failed'` na última tentativa do BullMQ (permite retries 2/3 e 3/3 funcionarem!)
        await supabase.from('campaign_flow_runs').update({
            ...(isFinalAttempt ? { status: 'failed' } : {}),
            last_error: err.message
        }).eq('id', run.id).eq('company_id', companyId);
        throw err;
    }
};

// =============================================================================
// INSCRIÇÃO DE LEADS & RETOMADA INSTANTÂNEA NA PISTA 1 (waiting_reply)
// =============================================================================

export const enrollLeadInFlow = async ({ companyId, flow, lead }) => {
    const triggers = (flow.nodes || []).filter(n => n.type === 'trigger');
    if (triggers.length === 0) throw new Error('Fluxo sem nó Gatilho (trigger).');

    const startNode = triggers[0];
    const cleanPhone = String(lead.phone || '').replace(/\D/g, '');
    const contactJid = lead.jid || (cleanPhone ? `${cleanPhone}@s.whatsapp.net` : null);
    if (!contactJid) throw new Error('Lead sem telefone/JID válido.');

    // Deduplicação: não inscreve o mesmo telefone em duplicidade enquanto já houver run ativo neste fluxo
    if (cleanPhone) {
        const { data: existingRun } = await supabase
            .from('campaign_flow_runs')
            .select('*')
            .eq('company_id', companyId)
            .eq('flow_id', flow.id)
            .eq('phone', cleanPhone)
            .in('status', ['running', 'waiting_delay', 'waiting_reply'])
            .limit(1)
            .maybeSingle();
        if (existingRun) return existingRun;
    }

    const { data: run, error } = await supabase
        .from('campaign_flow_runs')
        .insert({
            company_id: companyId,
            flow_id: flow.id,
            flow_version: flow.version || 1,
            lead_id: lead.id || null,
            contact_jid: contactJid,
            phone: cleanPhone,
            lead_name: lead.name || 'Cliente',
            current_node_id: startNode.id,
            status: 'running',
            context: { enrolled_at: new Date().toISOString() }
        })
        .select()
        .single();

    if (error) throw error;

    await enqueueFlowStep({
        runId: run.id,
        flowId: flow.id,
        companyId,
        nodeId: startNode.id,
        stepCount: 0,
        delayMs: 0
    });

    return run;
};

/**
 * Chamado na Pista 1 (messageHandler.js) com latência O(1) via Redis.
 * Se o contato tem um fluxo aguardando resposta (waiting_reply), acorda o fluxo imediatamente!
 * Retorna { handled: boolean, delegateToAi: boolean }.
 */
export const resumeWaitingFlowOnMessage = async ({ companyId, remoteJid, text, interactiveReply, messageId }) => {
    const contactKey = aiStateStore.normalizeContactKey(remoteJid);
    if (!companyId || !contactKey) return { handled: false, delegateToAi: false };

    const redis = getRedisClient();
    if (!redis || redis.status !== 'ready') return { handled: false, delegateToAi: false };

    const raw = await redis.get(waitingRedisKey(companyId, contactKey));
    if (!raw) return { handled: false, delegateToAi: false };

    let waiting;
    try {
        waiting = JSON.parse(raw);
    } catch {
        return { handled: false, delegateToAi: false };
    }

    const cleanText = String(text || interactiveReply?.text || '').trim();

    // Verifica estado real do fluxo: se foi encerrado no STOP (status === 'stopped' ou ai_active === false), limpa ponteiro e não retoma!
    const { data: flowMeta } = await supabase
        .from('campaign_flows')
        .select('id, name, status, ai_active, edges, session_id, optout_config')
        .eq('id', waiting.flowId)
        .eq('company_id', companyId)
        .maybeSingle();

    if (!flowMeta || flowMeta.status === 'stopped' || flowMeta.ai_active === false) {
        await clearWaitingPointer(companyId, contactKey);
        return { handled: false, delegateToAi: false };
    }

    // Opt-out global automático + detecção inteligente de recusa/desinteresse
    if (OPT_OUT_REGEX.test(cleanText) || campaignOptoutService.detectRefusalOrDisinterest(cleanText)) {
        await clearWaitingPointer(companyId, contactKey);
        const cleanPhone = String(remoteJid).split('@')[0].replace(/\D/g, '');
        await supabase.from('campaign_flow_runs').update({
            status: 'stopped',
            opt_out: true,
            last_error: 'opt_out_by_lead',
            completed_at: new Date()
        }).eq('id', waiting.runId);
        const optCfg = flowMeta.optout_config || {};
        const sid = flowMeta.session_id || await getSessionId(companyId).catch(() => null);
        await campaignOptoutService.markLeadOptedOut({
            companyId,
            flowId: waiting.flowId,
            phone: cleanPhone || contactKey,
            reason: 'flow_refusal_detected',
            lastMessage: cleanText,
            optoutConfig: optCfg,
            sessionId: sid,
            remoteJid
        }).catch(() => {});
        console.log(`🛑 [FLOW ENGINE] Opt-out/recusa detectado para ${contactKey}. Run ${waiting.runId} encerrado e registrado em campaign_optouts.`);
        return { handled: true, delegateToAi: false };
    }

    // Se o nó em espera for `ai_agent`, a resposta segue para o executor do ai_agent dentro do fluxo
    const { data: run } = await supabase
        .from('campaign_flow_runs')
        .select('id, context, flow_id, step_count')
        .eq('id', waiting.runId)
        .maybeSingle();

    if (!run) {
        await clearWaitingPointer(companyId, contactKey);
        return { handled: false, delegateToAi: false };
    }

    const updatedContext = {
        ...(run.context || {}),
        last_reply: cleanText,
        last_button_id: interactiveReply?.id || null,
        last_message_id: messageId || null,
        replied_at: new Date().toISOString()
    };

    await supabase.from('campaign_flow_runs').update({
        context: updatedContext,
        status: 'running',
        resume_at: null
    }).eq('id', run.id);

    await clearWaitingPointer(companyId, contactKey);

    if (waiting.nodeType === 'ai_agent') {
        await enqueueFlowStep({
            runId: run.id,
            flowId: waiting.flowId,
            companyId,
            nodeId: waiting.nodeId,
            stepCount: (run.step_count || waiting.stepCount || 1),
            delayMs: 0
        });
        return { handled: true, delegateToAi: false };
    }

    // Caso padrão (wait_delay em modo wait_reply): avança pela saída `replied`
    const { data: flow } = await supabase.from('campaign_flows').select('edges').eq('id', waiting.flowId).maybeSingle();
    const nextEdges = findNextEdges(flow?.edges || [], waiting.nodeId, 'replied');
    if (nextEdges.length === 0) {
        await supabase.from('campaign_flow_runs').update({ status: 'completed', completed_at: new Date() }).eq('id', run.id);
        return { handled: true, delegateToAi: false };
    }

    await enqueueFlowStep({
        runId: run.id,
        flowId: waiting.flowId,
        companyId,
        nodeId: nextEdges[0].target,
        stepCount: (run.step_count || waiting.stepCount || 1) + 1,
        delayMs: 200
    });

    return { handled: true, delegateToAi: false };
};

// =============================================================================
// SIMULADOR / DRY-RUN (SEM DISPARAR WHATSAPP REAL)
// =============================================================================

export const simulateFlowDryRun = (flow, sampleLead = {}) => {
    const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
    const edges = Array.isArray(flow.edges) ? flow.edges : [];
    const triggers = nodes.filter(n => n.type === 'trigger');
    if (triggers.length === 0) {
        return { ok: false, error: 'Fluxo sem nó Gatilho (trigger).', trace: [] };
    }

    const ctx = {
        lead_name: sampleLead.name || 'Maria Teste',
        phone: sampleLead.phone || '5511999999999',
        campaign_name: flow.name || 'Campanha Simulada',
        last_reply: sampleLead.reply || 'Tenho interesse, quero saber mais!'
    };

    const trace = [];
    let current = triggers[0];
    let steps = 0;

    while (current && steps < 30) {
        steps++;
        let branch = 'out';
        let preview = current.data?.label || current.type;

        if (current.type === 'dispatch_message') {
            const blocks = Array.isArray(current.data?.blocks) ? current.data.blocks : [];
            preview = blocks.length > 0
                ? blocks.map(b => {
                    if (b.type === 'album') {
                        const items = Array.isArray(b.album) ? b.album : [];
                        const cap = items.map(i => i.caption).filter(Boolean).join('; ');
                        return `[album] ${items.length} mídia(s)${cap ? ` — ${renderTemplate(cap, ctx)}` : ''}`;
                    }
                    if (b.type === 'carousel') {
                        const cards = b.carousel?.cards || [];
                        return `[carousel] ${cards.length} card(s)${b.carousel?.bodyText ? ` — ${renderTemplate(b.carousel.bodyText, ctx)}` : ''}`;
                    }
                    if (b.type === 'interactive_list') {
                        const rows = b.list?.sections?.[0]?.rows?.length || 0;
                        return `[interactive_list] ${renderTemplate(b.content || b.list?.title || 'Menu', ctx)} (${rows} opções)`;
                    }
                    if (b.type === 'poll') {
                        return `[poll] ${renderTemplate(b.poll?.name || 'Enquete', ctx)} (${(b.poll?.options || []).length} opções)`;
                    }
                    return `[${b.type}] ${renderTemplate(b.content || b.caption || b.headerTitle || b.fileName || '', ctx)}`;
                }).join(' | ')
                : renderTemplate(current.data?.content || '(vazio)', ctx);
        } else if (current.type === 'wait_delay') {
            branch = current.data?.wait_mode === 'wait_reply' ? 'replied' : 'timeout';
            preview = current.data?.wait_mode === 'wait_reply'
                ? `Aguarda resposta (timeout ${current.data?.timeout_hours || 24}h) -> simulando RESPONDEU`
                : `Aguarda ${current.data?.delay_amount || 1} ${current.data?.delay_unit || 'minutes'}`;
        } else if (current.type === 'ab_split') {
            branch = 'variant_a';
            preview = `Split ${current.data?.split_percent_a ?? 50}% / ${100 - (current.data?.split_percent_a ?? 50)}% -> simulando Variante A`;
        } else if (current.type === 'ai_agent') {
            branch = 'goal_met';
            preview = `Agente IA (Objetivo: ${current.data?.objective || 'Padrão'}) -> simulando Objetivo Atingido`;
        } else if (current.type === 'condition_router') {
            const routes = Array.isArray(current.data?.routes) ? current.data.routes : [];
            const replyLower = String(ctx.last_reply || '').toLowerCase();
            const matched = routes.find(r => {
                if (r.match_type === 'keyword_contains' && r.value) {
                    return String(r.value).split(',').some(kw => kw.trim() && replyLower.includes(kw.trim().toLowerCase()));
                }
                return false;
            }) || routes[0] || null;
            branch = matched?.id || 'else';
            preview = `Roteador (resposta: "${ctx.last_reply}") -> rota "${matched?.label || 'Senão'}"`;
        } else if (current.type === 'schedule_meeting') {
            branch = 'booked';
            preview = 'Agendamento -> simulando Agendado';
        } else if (current.type === 'stop_and_alert' || current.type === 'human_handoff') {
            trace.push({ step: steps, nodeId: current.id, nodeType: current.type, label: current.data?.label || current.type, branch: 'stop', preview });
            break;
        }

        trace.push({ step: steps, nodeId: current.id, nodeType: current.type, label: current.data?.label || current.type, branch, preview });

        const nextEdges = findNextEdges(edges, current.id, branch);
        if (nextEdges.length === 0) break;
        current = nodes.find(n => n.id === nextEdges[0].target) || null;
    }

    return { ok: true, steps: trace.length, trace };
};

/**
 * Dispara automaticamente fluxos ativos configurados com gatilho de Palavra-Chave (`trigger_source: 'keyword'`).
 * Usa cache Redis de 60s para manter latência O(1) sob centenas de usuários simultâneos.
 */
export const matchAndTriggerKeywordFlows = async ({ companyId, remoteJid, text, pushName }) => {
    const cleanText = String(text || '').trim().toLowerCase();
    if (!cleanText || !companyId || !remoteJid) return { triggered: false };

    const redis = getRedisClient();
    const cacheKey = `flow:kw_triggers:${companyId}`;
    let activeFlows = null;

    if (redis && redis.status === 'ready') {
        const cached = await redis.get(cacheKey);
        if (cached) {
            try { activeFlows = JSON.parse(cached); } catch {}
        }
    }

    if (!activeFlows) {
        const { data } = await supabase
            .from('campaign_flows')
            .select('id, name, version, nodes, edges, anti_ban_config, session_id, ai_active')
            .eq('company_id', companyId)
            .eq('status', 'active')
            .neq('ai_active', false);
        activeFlows = (data || []).filter(f =>
            Array.isArray(f.nodes) && f.nodes.some(n => n.type === 'trigger' && n.data?.trigger_source === 'keyword')
        );
        if (redis && redis.status === 'ready') {
            await redis.set(cacheKey, JSON.stringify(activeFlows), 'EX', 60);
        }
    }

    if (!activeFlows || activeFlows.length === 0) return { triggered: false };

    for (const flow of activeFlows) {
        const triggerNode = flow.nodes.find(n => n.type === 'trigger' && n.data?.trigger_source === 'keyword');
        const kws = Array.isArray(triggerNode?.data?.keywords) ? triggerNode.data.keywords : [];
        const matched = kws.some(k => k && cleanText.includes(String(k).trim().toLowerCase()));
        if (!matched) continue;

        const cleanPhone = String(remoteJid).split('@')[0].replace(/\D/g, '');
        const activeOptout = await campaignOptoutService.getActiveOptout(companyId, cleanPhone, { flowId: flow.id }).catch(() => null);
        if (activeOptout && !campaignOptoutService.looksLikeExplicitInterest(cleanText)) continue;
        const phoneVariants = [cleanPhone];
        if (cleanPhone.startsWith('55') && cleanPhone.length === 13 && cleanPhone[4] === '9') {
            phoneVariants.push(cleanPhone.slice(0, 4) + cleanPhone.slice(5));
        } else if (cleanPhone.startsWith('55') && cleanPhone.length === 12) {
            phoneVariants.push(cleanPhone.slice(0, 4) + '9' + cleanPhone.slice(4));
        }
        const { data: lead } = await supabase
            .from('leads')
            .select('id, name, phone')
            .eq('company_id', companyId)
            .in('phone', phoneVariants)
            .limit(1)
            .maybeSingle();

        await enrollLeadInFlow({
            companyId,
            flow,
            lead: { id: lead?.id || null, name: lead?.name || pushName || 'Cliente', phone: lead?.phone || cleanPhone, jid: remoteJid }
        });
        return { triggered: true, flowId: flow.id };
    }

    return { triggered: false };
};

// =============================================================================
// WORKER BULLMQ DA FILA DE FLUXOS (Conexão dedicada — nunca trava singleton Redis!)
// =============================================================================

let flowWorker = null;
const serverRole = process.env.SERVER_ROLE || 'monolith';
if (redisConnection && (serverRole === 'monolith' || serverRole === 'worker')) {
    const workerRedisConnection = typeof redisConnection.duplicate === 'function'
        ? redisConnection.duplicate({ maxRetriesPerRequest: null })
        : redisConnection;

    let lastFlowWorkerErrLog = 0;
    if (workerRedisConnection !== redisConnection && typeof workerRedisConnection.on === 'function') {
        workerRedisConnection.on('error', (err) => {
            const now = Date.now();
            if (now - lastFlowWorkerErrLog > 30000) {
                lastFlowWorkerErrLog = now;
                console.error(`[CRITICAL] [FLOW WORKER REDIS] Erro de conexão: ${err?.message || err}`);
            }
        });
    }

    flowWorker = new Worker('flow_execution_queue', async (job) => {
        if (job.name === 'execute_node') {
            const maxAttempts = Number(job.opts?.attempts || 1);
            const isFinalAttempt = (Number(job.attemptsMade || 0) + 1) >= maxAttempts;
            await executeFlowNode({ ...job.data, isFinalAttempt });
        }
    }, {
        connection: workerRedisConnection,
        concurrency: Number(process.env.FLOW_WORKER_CONCURRENCY) || 15
    });

    flowWorker.on('failed', (job, err) => {
        const msg = err?.message || String(err);
        if (msg.includes('Missing key for job') || msg.includes('could not renew lock')) {
            const now = Date.now();
            if (now - lastFlowWorkerErrLog > 30000) {
                lastFlowWorkerErrLog = now;
                console.warn(`[WARN] [FLOW WORKER] Instabilidade transitória de lock/Redis (job ${job?.id}): ${msg}`);
            }
            return;
        }
        console.error(`[ERROR] [FLOW WORKER] Job ${job?.id} falhou: ${msg}`);
    });
    flowWorker.on('error', (err) => {
        const now = Date.now();
        if (now - lastFlowWorkerErrLog > 30000) {
            lastFlowWorkerErrLog = now;
            const msg = err?.message || String(err);
            const level = (msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT')) ? 'CRITICAL' : 'WARN';
            console.error(`[${level}] [FLOW WORKER] Erro interno: ${msg}`);
        }
    });
    console.log('[INFO] [FLOW ENGINE] Worker BullMQ `flow_execution_queue` ativo!');
}

export { flowWorker };
