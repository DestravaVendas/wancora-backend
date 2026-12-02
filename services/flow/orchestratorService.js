import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import { aiStateStore } from '../ai/aiStateStore.js';
import { whatsappGateway } from '../gateway/whatsappGateway.js';
import { getSessionId } from '../../controllers/whatsappController.js';
import { OrchestratorPatchListSchema, validateFlowGraph } from '../../lib/flowSchemas.js';
import { Logger } from '../../utils/logger.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const getCleanPhone = (jidOrPhone) => String(jidOrPhone || '').split('@')[0].replace(/\D/g, '');

const getGeminiForCompany = async (companyId) => {
    const cfg = await aiStateStore.getCompanyAIConfig(companyId);
    const key = (cfg?.aiConfig?.apiKey || process.env.API_KEY || process.env.GEMINI_API_KEY || '').trim();
    if (!key || key.length < 10) return null;
    return { ai: new GoogleGenAI({ apiKey: key }), cfg };
};

// =============================================================================
// 1. MOTOR DE PATCH SEGURO COM SNAPSHOT E ROLLBACK
// =============================================================================

export const applyFlowPatch = async ({ companyId, flowId, patchOps, summary = 'Ajuste via IA Orquestradora' }) => {
    const parsed = OrchestratorPatchListSchema.safeParse(patchOps);
    if (!parsed.success) {
        throw new Error(`Patch inválido: ${JSON.stringify(parsed.error.flatten().fieldErrors)}`);
    }

    const { data: flow, error } = await supabase
        .from('campaign_flows')
        .select('*')
        .eq('id', flowId)
        .eq('company_id', companyId)
        .single();

    if (error || !flow) throw new Error('Campanha/Fluxo não encontrado.');

    let nodes = structuredClone(Array.isArray(flow.nodes) ? flow.nodes : []);
    let edges = structuredClone(Array.isArray(flow.edges) ? flow.edges : []);
    let status = flow.status;
    let antiBan = structuredClone(flow.anti_ban_config || {});

    for (const op of parsed.data) {
        if (op.op === 'update_node_data') {
            const idx = nodes.findIndex(n => n.id === op.node_id);
            if (idx === -1) throw new Error(`Nó "${op.node_id}" não encontrado no fluxo.`);
            nodes[idx] = { ...nodes[idx], data: { ...(nodes[idx].data || {}), ...op.patch } };
        } else if (op.op === 'add_node') {
            nodes.push(op.node);
        } else if (op.op === 'remove_node') {
            nodes = nodes.filter(n => n.id !== op.node_id);
            edges = edges.filter(e => e.source !== op.node_id && e.target !== op.node_id);
        } else if (op.op === 'add_edge') {
            edges.push(op.edge);
        } else if (op.op === 'remove_edge') {
            edges = edges.filter(e => e.id !== op.edge_id);
        } else if (op.op === 'update_flow_status') {
            status = op.status;
        } else if (op.op === 'update_anti_ban') {
            antiBan = { ...antiBan, ...op.anti_ban_config };
        }
    }

    if (status === 'active') {
        const check = validateFlowGraph(nodes, edges);
        if (!check.valid) {
            throw new Error(`Patch rejeitado (grafo ficaria inválido): ${check.errors.join('; ')}`);
        }
    }

    const previousVersion = flow.version || 1;
    const nextVersion = previousVersion + 1;

    const { data: updated, error: updErr } = await supabase
        .from('campaign_flows')
        .update({
            nodes,
            edges,
            status,
            anti_ban_config: antiBan,
            version: nextVersion
        })
        .eq('id', flowId)
        .eq('company_id', companyId)
        .select()
        .single();

    if (updErr) throw updErr;

    await supabase.from('campaign_flow_versions').insert({
        company_id: companyId,
        flow_id: flowId,
        version: nextVersion,
        nodes,
        edges,
        anti_ban_config: antiBan,
        changed_by: 'orchestrator',
        change_summary: summary
    });

    return { flow: updated, previousVersion, nextVersion };
};

export const rollbackLastOrchestratorChange = async (companyId) => {
    const { data: lastOrch } = await supabase
        .from('campaign_flow_versions')
        .select('flow_id, version, change_summary')
        .eq('company_id', companyId)
        .eq('changed_by', 'orchestrator')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (!lastOrch) return null;

    const { data: prevSnap } = await supabase
        .from('campaign_flow_versions')
        .select('*')
        .eq('flow_id', lastOrch.flow_id)
        .eq('company_id', companyId)
        .lt('version', lastOrch.version)
        .order('version', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (!prevSnap) return null;

    const { data: flow } = await supabase
        .from('campaign_flows')
        .select('name, version')
        .eq('id', lastOrch.flow_id)
        .single();

    const newVersion = (flow?.version || lastOrch.version) + 1;
    await supabase
        .from('campaign_flows')
        .update({
            nodes: prevSnap.nodes,
            edges: prevSnap.edges,
            ...(prevSnap.anti_ban_config ? { anti_ban_config: prevSnap.anti_ban_config } : {}),
            version: newVersion
        })
        .eq('id', lastOrch.flow_id)
        .eq('company_id', companyId);

    await supabase.from('campaign_flow_versions').insert({
        company_id: companyId,
        flow_id: lastOrch.flow_id,
        version: newVersion,
        nodes: prevSnap.nodes,
        edges: prevSnap.edges,
        anti_ban_config: prevSnap.anti_ban_config,
        changed_by: 'rollback',
        change_summary: `Rollback via WhatsApp para v${prevSnap.version}`
    });

    return { flowName: flow?.name || lastOrch.flow_id, restoredFrom: prevSnap.version, newVersion };
};

// =============================================================================
// 2. AUDITORIA PERIÓDICA E RELATÓRIO EXECUTIVO NO WHATSAPP
// =============================================================================

export const auditCompanyFlows = async (companyId, { notifyWhatsApp = true } = {}) => {
    const { data: flows } = await supabase
        .from('campaign_flows')
        .select('id, name, status, version, nodes, edges, orchestrator_enabled')
        .eq('company_id', companyId)
        .eq('orchestrator_enabled', true)
        .in('status', ['active', 'paused']);

    if (!flows || flows.length === 0) return { audited: 0, summary: 'Nenhuma campanha visual ativa para auditar.' };

    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const lines = [];
    let severity = 'info';

    for (const flow of flows) {
        const [{ data: runs }, { data: logs }] = await Promise.all([
            supabase.from('campaign_flow_runs').select('status, ab_variant, opt_out').eq('flow_id', flow.id).gte('started_at', since),
            supabase.from('campaign_flow_step_logs').select('node_id, node_type, status, error_message').eq('flow_id', flow.id).gte('created_at', since)
        ]);

        const totalRuns = runs?.length || 0;
        const failedRuns = (runs || []).filter(r => r.status === 'failed').length;
        const completedRuns = (runs || []).filter(r => r.status === 'completed').length;
        const waitingRuns = (runs || []).filter(r => r.status === 'waiting_reply' || r.status === 'waiting_delay').length;
        const optOuts = (runs || []).filter(r => r.opt_out).length;
        const failRate = totalRuns > 0 ? Math.round((failedRuns / totalRuns) * 100) : 0;

        if (failRate >= 20) severity = 'critical';
        else if (failRate >= 10 || optOuts >= 3) severity = severity === 'critical' ? 'critical' : 'warning';

        lines.push(
            `📊 *${flow.name}* (${flow.status} | v${flow.version})\n` +
            `• Entradas (24h): ${totalRuns} | Concluídos: ${completedRuns} | Em andamento: ${waitingRuns}\n` +
            `• Falhas: ${failedRuns} (${failRate}%) | Opt-outs: ${optOuts}`
        );

        await supabase.from('campaign_flows').update({ last_audited_at: new Date() }).eq('id', flow.id);
    }

    const reportText = `🧠 *Relatório da IA Orquestradora (Últimas 24h)*\n\n${lines.join('\n\n')}\n\n💬 _Você pode responder aqui mesmo para ajustar qualquer campanha (ex: "pausa a campanha X", "muda o timeout para 48h" ou "desfazer")._`;

    const cfg = await aiStateStore.getCompanyAIConfig(companyId);
    const adminPhones = Array.isArray(cfg?.aiConfig?.orchestrator_phones)
        ? cfg.aiConfig.orchestrator_phones.map(getCleanPhone).filter(p => p.length >= 10)
        : [];

    await supabase.from('orchestrator_reports').insert({
        company_id: companyId,
        report_type: 'periodic',
        severity,
        summary: reportText,
        sent_to_phones: adminPhones
    });

    if (notifyWhatsApp && adminPhones.length > 0) {
        const sessionId = await getSessionId(companyId);
        if (sessionId) {
            for (const phone of adminPhones) {
                await whatsappGateway.sendText({
                    sessionId,
                    companyId,
                    to: phone,
                    text: reportText,
                    origin: 'system',
                    timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, override_typing_time: 1000 }
                }).catch(() => {});
            }
        }
    }

    return { audited: flows.length, severity, summary: reportText };
};

// =============================================================================
// 3. COMANDO CONVERSACIONAL VIA WHATSAPP (COM WHITELIST ESTRITA DE GESTORES)
// =============================================================================

export const handleOrchestratorWhatsAppCommand = async ({ companyId, sessionId, remoteJid, text }) => {
    const cleanText = String(text || '').trim();
    if (!cleanText || !companyId || !remoteJid) return { handled: false };

    // Checagem O(1) via cache Redis de config da empresa
    const cfg = await aiStateStore.getCompanyAIConfig(companyId);
    const authorizedPhones = Array.isArray(cfg?.aiConfig?.orchestrator_phones)
        ? cfg.aiConfig.orchestrator_phones.map(getCleanPhone).filter(p => p.length >= 10)
        : [];

    if (authorizedPhones.length === 0) return { handled: false };

    const senderPhone = getCleanPhone(remoteJid);
    const isAuthorized = authorizedPhones.some(p => senderPhone === p || senderPhone.endsWith(p.slice(-10)));
    if (!isAuthorized) return { handled: false };

    const lower = cleanText.toLowerCase();
    const replyToAdmin = async (msg) => {
        const sid = sessionId || await getSessionId(companyId);
        if (!sid) return;
        await whatsappGateway.sendText({
            sessionId: sid,
            companyId,
            to: remoteJid,
            text: msg,
            origin: 'system',
            timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, override_typing_time: 800 }
        });
    };

    try {
        // Atalho 1: Rollback imediato
        if (/^(desfazer|rollback|reverter)$/i.test(lower)) {
            const rb = await rollbackLastOrchestratorChange(companyId);
            if (!rb) {
                await replyToAdmin('ℹ️ Não há nenhuma alteração recente da Orquestradora para desfazer.');
            } else {
                await replyToAdmin(`↩️ *Rollback concluído!*\nCampanha *${rb.flowName}* restaurada para v${rb.restoredFrom} (salva como v${rb.newVersion}).`);
            }
            return { handled: true };
        }

        // Atalho 2: Relatório instantâneo
        if (/^(relat[oó]rio|status\s+campanhas|auditoria)$/i.test(lower)) {
            const audit = await auditCompanyFlows(companyId, { notifyWhatsApp: false });
            await replyToAdmin(audit.summary);
            return { handled: true };
        }

        // Atalho 3: Aprovar/Rejeitar proposta numerada (#N)
        const propMatch = lower.match(/^(aprovar|rejeitar)\s+#?(\d+)$/i);
        if (propMatch) {
            const action = propMatch[1].toLowerCase();
            const code = parseInt(propMatch[2], 10);
            const { data: prop } = await supabase
                .from('orchestrator_proposals')
                .select('*')
                .eq('company_id', companyId)
                .eq('proposal_code', code)
                .eq('status', 'pending')
                .maybeSingle();

            if (!prop) {
                await replyToAdmin(`⚠️ Proposta #${code} não encontrada ou já processada.`);
                return { handled: true };
            }

            if (action === 'rejeitar') {
                await supabase.from('orchestrator_proposals').update({
                    status: 'rejected', decided_via: 'whatsapp', decided_by_phone: senderPhone, decided_at: new Date()
                }).eq('id', prop.id);
                await replyToAdmin(`❌ Proposta #${code} (*${prop.title}*) rejeitada.`);
                return { handled: true };
            }

            const applied = await applyFlowPatch({
                companyId,
                flowId: prop.flow_id,
                patchOps: prop.patch_ops,
                summary: `Proposta #${code}: ${prop.title}`
            });
            await supabase.from('orchestrator_proposals').update({
                status: 'applied',
                applied_version: applied.nextVersion,
                previous_version: applied.previousVersion,
                decided_via: 'whatsapp',
                decided_by_phone: senderPhone,
                decided_at: new Date()
            }).eq('id', prop.id);
            await replyToAdmin(`✅ Proposta #${code} aplicada na campanha *${applied.flow.name}* (v${applied.previousVersion} → v${applied.nextVersion}).\nResponda *DESFAZER* se quiser reverter.`);
            return { handled: true };
        }

        // Comando em Linguagem Natural via Gemini (interpretação + JSON Patch validado por Zod)
        const isCampaignIntent = /(campanha|fluxo|n[oó]|delay|timeout|pausa|ativa|vendedor|fila|bot[aã]o|follow|script|objetivo)/i.test(lower);
        if (!isCampaignIntent) return { handled: false };

        const geminiBundle = await getGeminiForCompany(companyId);
        if (!geminiBundle?.ai) {
            await replyToAdmin('⚠️ Chave API Gemini não configurada para processar comandos naturais.');
            return { handled: true };
        }

        const { data: flows } = await supabase
            .from('campaign_flows')
            .select('id, name, status, version, nodes, anti_ban_config')
            .eq('company_id', companyId)
            .neq('status', 'archived')
            .limit(15);

        const compactFlows = (flows || []).map(f => ({
            id: f.id,
            name: f.name,
            status: f.status,
            version: f.version,
            anti_ban_config: f.anti_ban_config,
            nodes: (f.nodes || []).map(n => ({ id: n.id, type: n.type, label: n.data?.label, data: n.data }))
        }));

        const sysPrompt = `Você é a IA Orquestradora de Campanhas do Wancora CRM.
Você recebeu uma instrução pelo WhatsApp de um GESTOR AUTORIZADO.
Campanhas atuais da empresa (JSON):
${JSON.stringify(compactFlows)}

Responda EXCLUSIVAMENTE um JSON válido (sem markdown) no formato:
{
  "action": "none" | "apply_patch",
  "flow_id": "uuid da campanha alvo ou null",
  "summary": "resumo curto da alteração",
  "patch_ops": [
    // Operações permitidas:
    // { "op": "update_node_data", "node_id": "...", "patch": { ... } }
    // { "op": "update_flow_status", "status": "active" | "paused" | "draft" }
    // { "op": "update_anti_ban", "anti_ban_config": { "daily_limit": 200 } }
  ],
  "reply": "resposta clara em português para o gestor"
}`;

        const res = await geminiBundle.ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: [{ role: 'user', parts: [{ text: cleanText }] }],
            config: { systemInstruction: sysPrompt, temperature: 0.1, responseMimeType: 'application/json' }
        });

        const parsed = JSON.parse(res.text || '{}');

        if (parsed.action === 'apply_patch' && parsed.flow_id && Array.isArray(parsed.patch_ops) && parsed.patch_ops.length > 0) {
            const applied = await applyFlowPatch({
                companyId,
                flowId: parsed.flow_id,
                patchOps: parsed.patch_ops,
                summary: parsed.summary || cleanText.slice(0, 120)
            });
            await replyToAdmin(
                `✅ *Alteração aplicada pela Orquestradora!*\n\n` +
                `${parsed.reply || parsed.summary}\n\n` +
                `📌 Campanha: *${applied.flow.name}* (v${applied.previousVersion} → v${applied.nextVersion})\n` +
                `↩️ Responda *DESFAZER* se quiser reverter imediatamente.`
            );
        } else {
            await replyToAdmin(parsed.reply || 'ℹ️ Entendi sua mensagem, mas não identifiquei qual campanha alterar. Informe o nome da campanha.');
        }

        return { handled: true };
    } catch (err) {
        Logger.error('orchestrator', 'Erro ao executar comando WhatsApp da Orquestradora', { error: err.message }, companyId);
        await replyToAdmin(`❌ Não consegui aplicar a alteração: ${err.message}`);
        return { handled: true };
    }
};
