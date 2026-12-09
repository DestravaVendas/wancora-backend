// =============================================================================
// 🔁 RECURRENCE WORKER — Programação Recorrente de Campanhas
// =============================================================================
// Roda a cada 5 minutos. Detecta campanhas com `recurrence_config.enabled = true`
// e `next_run_at <= NOW()`, re-enfileira os leads elegíveis (excluindo quem foi
// descartado pela IA) no campaignQueue e agenda automaticamente o próximo ciclo.
// =============================================================================

import { createClient } from '@supabase/supabase-js';
import { Logger } from '../utils/logger.js';
import { computeNextRunAt } from '../utils/recurrenceHelper.js';
import { campaignQueue } from './campaignQueue.js';
import { enrollLeadInFlow } from '../services/flow/flowExecutionEngine.js';
import { campaignOptoutService } from '../services/campaigns/campaignOptoutService.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const FIRST_RUN_DELAY_MS = 60 * 1000;
const RECURRENCE_INTERVAL_MS = 5 * 60 * 1000;
let isRunning = false;

const runRecurrenceCheck = async () => {
    if (isRunning || !campaignQueue) return;
    isRunning = true;

    try {
        const now = new Date();
        const { data: dueCampaigns, error } = await supabase
            .from('campaigns')
            .select('*')
            .lte('next_run_at', now.toISOString())
            .not('status', 'in', '("cancelled","stopped","paused","processing")')
            .neq('ai_active', false)
            .limit(20);

        if (error) {
            if (!String(error.message || '').includes('does not exist')) {
                Logger.error('recurrence', 'Erro ao buscar campanhas recorrentes', { error: error.message });
            }
            return;
        }

        if (!dueCampaigns || dueCampaigns.length === 0) return;

        for (const camp of dueCampaigns) {
            const recCfg = camp.recurrence_config;
            if (!recCfg || recCfg.enabled !== true) {
                await supabase.from('campaigns').update({ next_run_at: null }).eq('id', camp.id);
                continue;
            }

            // Claim atômico no banco ANTES de enfileirar (elimina 100% duplo disparo concorrente)
            const nextRun = computeNextRunAt(recCfg, now);
            const { data: claimed } = await supabase
                .from('campaigns')
                .update({
                    last_run_at: now.toISOString(),
                    next_run_at: nextRun ? nextRun.toISOString() : null,
                    updated_at: now.toISOString()
                })
                .eq('id', camp.id)
                .lte('next_run_at', now.toISOString())
                .select('id')
                .maybeSingle();

            if (!claimed) continue;

            // Busca destinatários originais da campanha (CRM + contatos importados de planilha/lista)
            const { data: campLeads } = await supabase
                .from('campaign_leads')
                .select('id, lead_id, phone, lead_name, variables, leads(id, name, phone, tags)')
                .eq('campaign_id', camp.id);

            const { data: optoutRows } = await supabase
                .from('campaign_optouts')
                .select('phone, campaign_id')
                .eq('company_id', camp.company_id)
                .eq('status', 'opted_out');
            const optedOutPhones = new Set();
            for (const o of (optoutRows || [])) {
                if (o.campaign_id && o.campaign_id !== camp.id) continue;
                for (const v of campaignOptoutService.normalizePhoneVariants(o.phone)) optedOutPhones.add(v);
            }

            const eligible = (campLeads || [])
                .map(row => {
                    const ld = Array.isArray(row.leads) ? row.leads[0] : row.leads;
                    return {
                        rowId: row.id,
                        leadId: ld?.id || row.lead_id || null,
                        phone: String(ld?.phone || row.phone || '').replace(/\D/g, ''),
                        name: ld?.name || row.lead_name || 'Cliente',
                        variables: row.variables || {},
                        tags: Array.isArray(ld?.tags) ? ld.tags : []
                    };
                })
                .filter(r => r.phone.length >= 10 && !r.tags.includes('DESCARTADO_IA') && !r.tags.includes('OPT_OUT') && !optedOutPhones.has(r.phone));

            if (eligible.length === 0) continue;

            // Reseta campaign_leads elegíveis em chunks de 500 (evita estouro de URL PostgREST)
            const eligibleRowIds = eligible.map(r => r.rowId);
            for (let i = 0; i < eligibleRowIds.length; i += 500) {
                await supabase
                    .from('campaign_leads')
                    .update({ status: 'pending', error_log: null, sent_at: null })
                    .in('id', eligibleRowIds.slice(i, i + 500));
            }

            const wc = camp.warmup_config || {};
            const abTest = wc.abTest || { enabled: false };
            const splitA = abTest.enabled ? (Number(abTest.splitPercentA) || 50) : 100;

            const jobs = eligible.map((rec, idx) => {
                const variant = abTest.enabled && abTest.messageB ? ((idx % 100) < splitA ? 'A' : 'B') : 'A';
                return {
                    name: `camp_${camp.id}_rec_${now.getTime()}_${idx}`,
                    data: {
                        campaignId: camp.id,
                        campaignLeadRowId: rec.rowId,
                        campaignName: camp.name,
                        companyId: camp.company_id,
                        leadId: rec.leadId,
                        phone: rec.phone,
                        leadName: rec.name,
                        variables: rec.variables,
                        variant,
                        sequenceIndex: idx,
                        messageTemplate: variant === 'B' ? abTest.messageB : camp.message_template,
                        media: variant === 'B' ? (abTest.mediaB || wc.media || null) : (wc.media || null),
                        enableAiFollowup: camp.enable_ai_followup !== false,
                        followupAgentId: camp.followup_agent_id || null,
                        aiWindowDays: Math.max(1, Number(camp.ai_window_days) || 7)
                    },
                    opts: {
                        delay: 0,
                        removeOnComplete: true,
                        removeOnFail: { count: 500 }
                    }
                };
            });

            for (let i = 0; i < jobs.length; i += 500) {
                await campaignQueue.addBulk(jobs.slice(i, i + 500));
            }
            const enqueued = jobs.length;

            await supabase
                .from('campaigns')
                .update({
                    status: 'processing',
                    processed_count: 0,
                    failed_count: 0,
                    total_leads: enqueued,
                    stats: { total: enqueued, sent: 0, failed: 0, processed: 0, ab: { a_sent: 0, b_sent: 0, a_failed: 0, b_failed: 0 } },
                    last_run_at: now.toISOString(),
                    next_run_at: nextRun ? nextRun.toISOString() : null,
                    updated_at: now.toISOString()
                })
                .eq('id', camp.id);

            Logger.info('recurrence', `Campanha recorrente "${camp.name}" disparada (${enqueued} leads). Próxima: ${nextRun ? nextRun.toISOString() : 'encerrada'}.`, { campaignId: camp.id }, camp.company_id);
            console.log(`🔁 [RECURRENCE] Campanha "${camp.name}" re-disparada para ${enqueued} leads. Próxima execução: ${nextRun ? nextRun.toISOString() : 'nenhuma'}`);
        }

        // --- PARTE 2: FLUXOS VISUAIS DE CAMPANHA RECORRENTES (campaign_flows) ---
        const { data: dueFlows, error: fErr } = await supabase
            .from('campaign_flows')
            .select('*')
            .eq('status', 'active')
            .neq('ai_active', false)
            .lte('next_run_at', now.toISOString())
            .limit(15);

        if (!fErr && dueFlows && dueFlows.length > 0) {
            for (const flow of dueFlows) {
                const recCfg = flow.recurrence_config;
                if (!recCfg || recCfg.enabled !== true) {
                    await supabase.from('campaign_flows').update({ next_run_at: null }).eq('id', flow.id).eq('company_id', flow.company_id);
                    continue;
                }

                const nextRun = computeNextRunAt(recCfg, now);

                // Claim atômico de next_run_at ANTES de inscrever leads (elimina duplo disparo concorrente)
                const { data: claimedFlow, error: claimErr } = await supabase
                    .from('campaign_flows')
                    .update({
                        last_run_at: now.toISOString(),
                        next_run_at: nextRun ? nextRun.toISOString() : null
                    })
                    .eq('id', flow.id)
                    .eq('company_id', flow.company_id)
                    .eq('next_run_at', flow.next_run_at)
                    .select('id')
                    .maybeSingle();

                if (claimErr || !claimedFlow) continue;

                const triggerNode = (Array.isArray(flow.nodes) ? flow.nodes : []).find(n => n?.type === 'trigger');
                const targetTags = Array.isArray(triggerNode?.data?.target_tags) ? triggerNode.data.target_tags : [];
                const stageId = triggerNode?.data?.stage_id || null;

                let lq = supabase
                    .from('leads')
                    .select('id, name, phone, tags')
                    .eq('company_id', flow.company_id)
                    .neq('status', 'archived')
                    .not('phone', 'is', null);

                if (stageId) lq = lq.eq('pipeline_stage_id', stageId);
                else if (targetTags.length > 0) lq = lq.overlaps('tags', targetTags);

                const { data: flowOptRows } = await supabase
                    .from('campaign_optouts')
                    .select('phone, flow_id, campaign_id')
                    .eq('company_id', flow.company_id)
                    .eq('status', 'opted_out');
                const flowOptedOut = new Set();
                for (const o of (flowOptRows || [])) {
                    const isGlobal = !o.flow_id && !o.campaign_id;
                    if (!isGlobal && o.flow_id !== flow.id) continue;
                    for (const v of campaignOptoutService.normalizePhoneVariants(o.phone)) flowOptedOut.add(v);
                }

                const { data: flowLeads } = await lq.limit(500);
                const eligibleLeads = (flowLeads || []).filter(ld => {
                    const tags = Array.isArray(ld.tags) ? ld.tags : [];
                    const cleanP = String(ld.phone || '').replace(/\D/g, '');
                    return cleanP.length >= 10 && !tags.includes('DESCARTADO_IA') && !tags.includes('OPT_OUT') && !flowOptedOut.has(cleanP);
                });

                let enrolled = 0;
                for (const lead of eligibleLeads) {
                    try {
                        await enrollLeadInFlow({ companyId: flow.company_id, flow, lead });
                        enrolled++;
                    } catch {}
                }

                console.log(`🔁 [RECURRENCE FLOW] Fluxo "${flow.name}" disparado para ${enrolled} leads. Próxima: ${nextRun ? nextRun.toISOString() : 'nenhuma'}`);
            }
        }
    } catch (e) {
        Logger.error('recurrence', 'Erro geral no Recurrence Worker', { error: e.message });
    } finally {
        isRunning = false;
    }
};

export const startRecurrenceWorker = () => {
    console.log(`🔁 [RECURRENCE] Worker de Campanhas Recorrentes iniciado (ciclo 5 min).`);
    setTimeout(() => {
        runRecurrenceCheck();
        setInterval(runRecurrenceCheck, RECURRENCE_INTERVAL_MS);
    }, FIRST_RUN_DELAY_MS);
};
