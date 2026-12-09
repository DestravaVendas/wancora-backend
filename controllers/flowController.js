import { aiStateStore } from '../services/ai/aiStateStore.js';
import { leadTracker } from '../services/tracking/leadTracker.js';
import { campaignOptoutService } from '../services/campaigns/campaignOptoutService.js';
import getRedisClient from '../services/redisClient.js';
import { createClient } from '@supabase/supabase-js';
import {
    CampaignFlowCreateSchema,
    CampaignFlowUpdateSchema,
    EnrollLeadsSchema,
    SalesPoolCreateSchema,
    validateFlowGraph
} from '../lib/flowSchemas.js';
import { enrollLeadInFlow, simulateFlowDryRun } from '../services/flow/flowExecutionEngine.js';
import { computeNextRunAt } from '../utils/recurrenceHelper.js';

const extractFlowRecurrence = (nodes = [], status = 'draft') => {
    const trig = (Array.isArray(nodes) ? nodes : []).find(n => n?.type === 'trigger');
    const rec = trig?.data?.recurrence_config;
    if (trig?.data?.trigger_source === 'cron' && rec?.enabled) {
        const next = status === 'active' ? computeNextRunAt(rec, new Date()) : null;
        return { recurrence_config: rec, next_run_at: next ? next.toISOString() : null };
    }
    return { recurrence_config: { enabled: false }, next_run_at: null };
};

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

export const listFlows = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { data, error } = await supabase
            .from('campaign_flows')
            .select('id, name, description, objective, status, ai_active, stopped_at, version, nodes, session_id, anti_ban_config, orchestrator_enabled, ai_materials, optout_config, recurrence_config, next_run_at, last_run_at, metrics, last_audited_at, created_at, updated_at')
            .eq('company_id', companyId)
            .neq('status', 'archived')
            .order('updated_at', { ascending: false });

        if (error) throw error;
        res.json({ flows: data || [] });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const getFlowById = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;

        const [{ data: flow, error }, { data: versions }, { data: stepLogs }] = await Promise.all([
            supabase.from('campaign_flows').select('*').eq('id', id).eq('company_id', companyId).single(),
            supabase.from('campaign_flow_versions')
                .select('id, version, changed_by, change_summary, created_at')
                .eq('flow_id', id)
                .eq('company_id', companyId)
                .order('version', { ascending: false })
                .limit(20),
            supabase.from('campaign_flow_step_logs')
                .select('node_id, status, branch_taken')
                .eq('flow_id', id)
                .eq('company_id', companyId)
                .order('created_at', { ascending: false })
                .limit(500)
        ]);

        if (error || !flow) return res.status(404).json({ error: 'Fluxo de campanha não encontrado.' });

        // Agrega telemetria por nó para badges ao vivo no canvas
        const nodeTelemetry = {};
        for (const row of stepLogs || []) {
            if (!nodeTelemetry[row.node_id]) {
                nodeTelemetry[row.node_id] = { total: 0, success: 0, waiting: 0, failed: 0, stopped: 0 };
            }
            nodeTelemetry[row.node_id].total++;
            if (nodeTelemetry[row.node_id][row.status] !== undefined) {
                nodeTelemetry[row.node_id][row.status]++;
            }
        }

        res.json({ flow, versions: versions || [], nodeTelemetry });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const createFlow = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const parsed = CampaignFlowCreateSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'Payload inválido', details: parsed.error.flatten() });
        }

        const payload = parsed.data;
        if (payload.session_id) {
            const { data: instCheck } = await supabase
                .from('instances')
                .select('id')
                .eq('session_id', payload.session_id)
                .eq('company_id', companyId)
                .maybeSingle();
            if (!instCheck) {
                return res.status(403).json({ error: 'Instância WhatsApp não autorizada para esta organização.' });
            }
        }
        if (payload.status === 'active') {
            const check = validateFlowGraph(payload.nodes, payload.edges);
            if (!check.valid) {
                return res.status(400).json({ error: 'Grafo inválido para ativação', details: check.errors });
            }
        }

        const recMeta = extractFlowRecurrence(payload.nodes, payload.status);

        const { data: flow, error } = await supabase
            .from('campaign_flows')
            .insert({
                company_id: companyId,
                created_by: req.user?.id || null,
                ...payload,
                ...recMeta,
                version: 1
            })
            .select()
            .single();

        if (error) throw error;

        await supabase.from('campaign_flow_versions').insert({
            company_id: companyId,
            flow_id: flow.id,
            version: 1,
            nodes: flow.nodes,
            edges: flow.edges,
            anti_ban_config: flow.anti_ban_config,
            changed_by: 'user',
            changed_by_user_id: req.user?.id || null,
            change_summary: 'Versão inicial'
        });

        res.status(201).json({ flow });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const updateFlow = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;
        const parsed = CampaignFlowUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'Payload inválido', details: parsed.error.flatten() });
        }

        const { data: existing, error: fetchErr } = await supabase
            .from('campaign_flows')
            .select('*')
            .eq('id', id)
            .eq('company_id', companyId)
            .single();

        if (fetchErr || !existing) return res.status(404).json({ error: 'Fluxo não encontrado.' });

        const { change_summary, skip_version_snapshot, ...updates } = parsed.data;
        if (updates.session_id) {
            const { data: instCheck } = await supabase
                .from('instances')
                .select('id')
                .eq('session_id', updates.session_id)
                .eq('company_id', companyId)
                .maybeSingle();
            if (!instCheck) {
                return res.status(403).json({ error: 'Instância WhatsApp não autorizada para esta organização.' });
            }
        }
        const nextNodes = updates.nodes ?? existing.nodes;
        const nextEdges = updates.edges ?? existing.edges;
        const nextStatus = updates.status ?? existing.status;

        if (nextStatus === 'active') {
            const check = validateFlowGraph(nextNodes, nextEdges);
            if (!check.valid) {
                return res.status(400).json({ error: 'Grafo inválido para permanecer ativo', details: check.errors });
            }
        }

        const graphChanged = updates.nodes !== undefined || updates.edges !== undefined;
        const shouldVersion = graphChanged && !skip_version_snapshot;
        const nextVersion = shouldVersion ? (existing.version || 1) + 1 : (existing.version || 1);

        const recMeta = extractFlowRecurrence(nextNodes, nextStatus);

        const { data: updated, error: updErr } = await supabase
            .from('campaign_flows')
            .update({ ...updates, ...recMeta, version: nextVersion, updated_at: new Date().toISOString() })
            .eq('id', id)
            .eq('company_id', companyId)
            .select()
            .single();

        if (updErr) throw updErr;

        if (shouldVersion) {
            await supabase.from('campaign_flow_versions').insert({
                company_id: companyId,
                flow_id: id,
                version: nextVersion,
                nodes: updated.nodes,
                edges: updated.edges,
                anti_ban_config: updated.anti_ban_config,
                changed_by: 'user',
                changed_by_user_id: req.user?.id || null,
                change_summary: change_summary || `Edição manual v${nextVersion}`
            });
        }

        res.json({ flow: updated });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const deleteFlow = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;

        // Revoga imediatamente RAM + Redis + ponteiros flow:waiting:* antes de deletar
        try {
            const { leadTracker } = await import('../services/tracking/leadTracker.js');
            const { aiStateStore } = await import('../services/ai/aiStateStore.js');
            const getRedisClient = (await import('../services/redisClient.js')).default;
            leadTracker.revokeCampaignFromRam(companyId, id);

            const { data: activeRuns } = await supabase
                .from('campaign_flow_runs')
                .select('phone, contact_jid')
                .eq('flow_id', id)
                .eq('company_id', companyId)
                .in('status', ['running', 'waiting_delay', 'waiting_reply']);

            const redis = getRedisClient();
            for (const r of (activeRuns || [])) {
                const target = r.contact_jid || r.phone;
                if (!target) continue;
                const contactKey = aiStateStore.normalizeContactKey(target);
                if (redis && redis.status === 'ready') {
                    await redis.del(`flow:waiting:${companyId}:${contactKey}`).catch(() => {});
                }
                await aiStateStore.revokeLeadAuthorization(companyId, target).catch(() => {});
            }
        } catch {}

        const { error } = await supabase
            .from('campaign_flows')
            .delete()
            .eq('id', id)
            .eq('company_id', companyId);

        if (error) throw error;
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const setFlowStatus = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;
        const { status } = req.body || {};

        if (!['draft', 'active', 'paused', 'stopped', 'archived'].includes(status)) {
            return res.status(400).json({ error: 'Status inválido.' });
        }

        const { data: flow } = await supabase
            .from('campaign_flows')
            .select('*')
            .eq('id', id)
            .eq('company_id', companyId)
            .single();

        if (!flow) return res.status(404).json({ error: 'Fluxo não encontrado.' });

        if (status === 'active') {
            const check = validateFlowGraph(flow.nodes, flow.edges);
            if (!check.valid) {
                return res.status(400).json({ error: 'Corrija o grafo antes de ativar', details: check.errors, warnings: check.warnings });
            }
        }

        const isHardStop = status === 'stopped' || status === 'archived';
        const nowIso = new Date().toISOString();
        const recMeta = extractFlowRecurrence(flow.nodes, status);

        const { data: updated, error } = await supabase
            .from('campaign_flows')
            .update({
                status,
                ai_active: isHardStop ? false : true,
                ...(isHardStop ? { stopped_at: nowIso } : { stopped_at: null }),
                ...recMeta,
                updated_at: nowIso
            })
            .eq('id', id)
            .eq('company_id', companyId)
            .select()
            .single();

        if (error) throw error;

        if (isHardStop) {
            // Busca todos os runs do fluxo (ativos + completed) para revogar autorização da IA de todos os leads
            const { data: allRuns } = await supabase
                .from('campaign_flow_runs')
                .select('id, phone')
                .eq('flow_id', id)
                .eq('company_id', companyId)
                .limit(5000);

            await supabase
                .from('campaign_flow_runs')
                .update({ status: 'stopped', completed_at: nowIso, updated_at: nowIso })
                .eq('flow_id', id)
                .eq('company_id', companyId)
                .in('status', ['running', 'waiting_delay', 'waiting_reply']);

            leadTracker.revokeCampaignFromRam(companyId, id);
            const runPhones = Array.from(new Set((allRuns || []).map(r => r.phone).filter(Boolean)));
            const redis = getRedisClient();
            for (let i = 0; i < runPhones.length; i += 25) {
                await Promise.all(
                    runPhones.slice(i, i + 25).map(async p => {
                        await aiStateStore.revokeLeadAuthorization(companyId, p).catch(() => {});
                        if (redis && redis.status === 'ready') {
                            const digits = String(p).replace(/\D/g, '');
                            if (digits) {
                                await redis.del(`flow:waiting:${companyId}:${digits}`).catch(() => {});
                                await redis.del(`flow:waiting:${companyId}:${digits}@s.whatsapp.net`).catch(() => {});
                            }
                        }
                    })
                );
            }
            console.log(`🛑 [FLOW STOP] Fluxo ${id} encerrado definitivamente (ai_active=false, ${runPhones.length} leads revogados).`);
        }

        res.json({ flow: updated });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const rollbackFlowVersion = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;
        const targetVersion = Number(req.body?.version);

        const { data: flow } = await supabase
            .from('campaign_flows')
            .select('id, version')
            .eq('id', id)
            .eq('company_id', companyId)
            .single();

        if (!flow) return res.status(404).json({ error: 'Fluxo não encontrado.' });

        let versionQuery = supabase
            .from('campaign_flow_versions')
            .select('*')
            .eq('flow_id', id)
            .eq('company_id', companyId);

        if (targetVersion && Number.isInteger(targetVersion)) {
            versionQuery = versionQuery.eq('version', targetVersion);
        } else {
            versionQuery = versionQuery.lt('version', flow.version).order('version', { ascending: false }).limit(1);
        }

        const { data: snapList } = await versionQuery;
        const snap = Array.isArray(snapList) ? snapList[0] : snapList;
        if (!snap) return res.status(404).json({ error: 'Versão alvo para rollback não encontrada.' });

        const newVersion = (flow.version || 1) + 1;
        const { data: restored, error } = await supabase
            .from('campaign_flows')
            .update({
                nodes: snap.nodes,
                edges: snap.edges,
                ...(snap.anti_ban_config ? { anti_ban_config: snap.anti_ban_config } : {}),
                version: newVersion
            })
            .eq('id', id)
            .eq('company_id', companyId)
            .select()
            .single();

        if (error) throw error;

        await supabase.from('campaign_flow_versions').insert({
            company_id: companyId,
            flow_id: id,
            version: newVersion,
            nodes: snap.nodes,
            edges: snap.edges,
            anti_ban_config: snap.anti_ban_config,
            changed_by: 'rollback',
            changed_by_user_id: req.user?.id || null,
            change_summary: `Rollback para v${snap.version}`
        });

        res.json({ flow: restored, restoredFromVersion: snap.version });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const enrollLeads = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;
        const parsed = EnrollLeadsSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return res.status(400).json({ error: 'Parâmetros de inscrição inválidos', details: parsed.error.flatten() });
        }

        const { data: flow } = await supabase
            .from('campaign_flows')
            .select('*')
            .eq('id', id)
            .eq('company_id', companyId)
            .single();

        if (!flow) return res.status(404).json({ error: 'Fluxo não encontrado.' });

        const check = validateFlowGraph(flow.nodes, flow.edges);
        if (!check.valid) {
            return res.status(400).json({ error: 'Fluxo inválido', details: check.errors });
        }

        const hasExplicitFilter = Boolean(
            parsed.data.lead_ids?.length ||
            parsed.data.stage_id ||
            parsed.data.target_tags?.length ||
            req.body?.enroll_all_active === true
        );
        if (!hasExplicitFilter) {
            return res.status(400).json({
                error: 'Selecione pelo menos 1 filtro (leads, etapa ou tags) ou confirme o envio para toda a base ativa.'
            });
        }

        let query = supabase
            .from('leads')
            .select('id, name, phone, tags, status')
            .eq('company_id', companyId)
            .not('phone', 'is', null)
            .neq('status', 'archived');

        if (parsed.data.lead_ids?.length) {
            query = query.in('id', parsed.data.lead_ids);
        }
        if (parsed.data.stage_id) {
            query = query.eq('pipeline_stage_id', parsed.data.stage_id);
        }
        if (parsed.data.target_tags?.length) {
            query = query.overlaps('tags', parsed.data.target_tags);
        }

        const { data: rawLeads, error } = await query.limit(1000);
        if (error) throw error;

        // Exclui OPT_OUT / DESCARTADO_IA + campaign_optouts e deduplica por telefone canônico BR
        const { data: optRows } = await supabase
            .from('campaign_optouts')
            .select('phone, flow_id')
            .eq('company_id', companyId)
            .eq('status', 'opted_out');
        const optedOutSet = new Set();
        for (const o of (optRows || [])) {
            if (o.flow_id && o.flow_id !== flow.id) continue;
            for (const v of campaignOptoutService.normalizePhoneVariants(o.phone)) optedOutSet.add(v);
        }

        const seenCanon = new Set();
        const leads = (rawLeads || []).filter((l) => {
            const tags = Array.isArray(l.tags) ? l.tags : [];
            if (tags.includes('OPT_OUT') || tags.includes('DESCARTADO_IA')) return false;
            const digits = String(l.phone || '').replace(/\D/g, '');
            if (digits.length < 10) return false;
            if (optedOutSet.has(digits)) return false;
            const canon = (digits.startsWith('55') && digits.length === 13 && digits[4] === '9')
                ? digits.slice(0, 4) + digits.slice(5)
                : digits;
            if (seenCanon.has(canon)) return false;
            seenCanon.add(canon);
            return true;
        });

        if (leads.length === 0) {
            return res.status(400).json({ error: 'Nenhum lead elegível encontrado para este filtro.' });
        }

        if (parsed.data.dry_run) {
            const sim = simulateFlowDryRun(flow, { name: leads[0].name, phone: leads[0].phone });
            return res.json({ dry_run: true, eligible_leads: leads.length, simulation: sim });
        }

        // Garante que o fluxo esteja ativo e com IA ligada antes de enfileirar
        if (flow.status !== 'active' || flow.ai_active === false) {
            await supabase
                .from('campaign_flows')
                .update({ status: 'active', ai_active: true, stopped_at: null })
                .eq('id', flow.id)
                .eq('company_id', companyId);
            flow.status = 'active';
            flow.ai_active = true;
        }

        let enrolled = 0;
        let skipped = 0;
        for (const lead of leads) {
            try {
                await enrollLeadInFlow({ companyId, flow, lead });
                enrolled++;
            } catch {
                skipped++;
            }
        }

        res.json({ success: true, enrolled, skipped, total: leads.length });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const dryRunFlow = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;
        const { nodes, edges, name, sampleLead } = req.body || {};

        let flowToSim = null;
        if (Array.isArray(nodes) && Array.isArray(edges)) {
            flowToSim = { name: name || 'Simulação', nodes, edges };
        } else {
            const { data } = await supabase.from('campaign_flows').select('*').eq('id', id).eq('company_id', companyId).single();
            flowToSim = data;
        }

        if (!flowToSim) return res.status(404).json({ error: 'Fluxo não encontrado.' });
        const check = validateFlowGraph(flowToSim.nodes, flowToSim.edges);
        const simulation = simulateFlowDryRun(flowToSim, sampleLead || {});
        res.json({ validation: check, simulation });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const listFlowRuns = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { id } = req.params;
        const { data: runs, error } = await supabase
            .from('campaign_flow_runs')
            .select('id, lead_id, contact_jid, phone, lead_name, current_node_id, status, ab_variant, assigned_seller_name, assigned_seller_phone, step_count, resume_at, last_error, started_at, completed_at, updated_at')
            .eq('flow_id', id)
            .eq('company_id', companyId)
            .order('updated_at', { ascending: false })
            .limit(100);

        if (error) throw error;
        res.json({ runs: runs || [] });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

// =============================================================================
// CRUD DE POOLS DE VENDEDORES (ROUND-ROBIN JUSTO)
// =============================================================================

export const listSalesPools = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { data: pools, error } = await supabase
            .from('sales_round_robin_pools')
            .select('*, members:sales_round_robin_members(*)')
            .eq('company_id', companyId)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json({ pools: pools || [] });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const createSalesPool = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const parsed = SalesPoolCreateSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'Dados do pool inválidos', details: parsed.error.flatten() });
        }

        const { members, ...poolData } = parsed.data;
        const { data: pool, error } = await supabase
            .from('sales_round_robin_pools')
            .insert({ company_id: companyId, ...poolData })
            .select()
            .single();

        if (error) throw error;

        let insertedMembers = [];
        if (members && members.length > 0) {
            const rows = members.map((m, idx) => ({
                company_id: companyId,
                pool_id: pool.id,
                ...m,
                position: idx
            }));
            const { data: mData, error: mErr } = await supabase
                .from('sales_round_robin_members')
                .insert(rows)
                .select();
            if (mErr) throw mErr;
            insertedMembers = mData || [];
        }

        res.status(201).json({ pool: { ...pool, members: insertedMembers } });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const updateSalesPool = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { poolId } = req.params;
        const parsed = SalesPoolCreateSchema.partial().safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'Dados inválidos', details: parsed.error.flatten() });
        }

        const { members, ...poolUpdates } = parsed.data;
        const { data: pool, error } = await supabase
            .from('sales_round_robin_pools')
            .update(poolUpdates)
            .eq('id', poolId)
            .eq('company_id', companyId)
            .select()
            .single();

        if (error || !pool) return res.status(404).json({ error: 'Pool não encontrado.' });

        if (Array.isArray(members)) {
            await supabase.from('sales_round_robin_members').delete().eq('pool_id', poolId).eq('company_id', companyId);
            if (members.length > 0) {
                const rows = members.map((m, idx) => ({
                    company_id: companyId,
                    pool_id: poolId,
                    ...m,
                    position: idx
                }));
                await supabase.from('sales_round_robin_members').insert(rows);
            }
        }

        const { data: freshMembers } = await supabase
            .from('sales_round_robin_members')
            .select('*')
            .eq('pool_id', poolId)
            .eq('company_id', companyId)
            .order('position', { ascending: true });

        res.json({ pool: { ...pool, members: freshMembers || [] } });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};

export const deleteSalesPool = async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.companyId;
        const { poolId } = req.params;
        const { error } = await supabase
            .from('sales_round_robin_pools')
            .delete()
            .eq('id', poolId)
            .eq('company_id', companyId);
        if (error) throw error;
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
};
