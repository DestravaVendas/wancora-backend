// =============================================================================
// 📊 DAILY CAMPAIGN DIGEST & ANTI-SPAM AUDIT WORKER
// =============================================================================
// 1. Roda automaticamente no fim do dia (19:30 BRT) e também SOB DEMANDA (botão na UI)
// 2. Audita TODAS as conversas do dia em campanhas ativas/recentes:
//    - Detecta negativas/recusas e move AUTOMATICAMENTE para `campaign_optouts`
//      (cancelando cadências pendentes para evitar bloqueio/denúncia no WhatsApp!)
//    - Separa INTERESSE REAL (preço, proposta, agendamento, dúvidas comerciais)
//      de respostas apenas por educação ("ok", "obrigado", "vou ver").
// 3. Envia resumo executivo no WhatsApp dos gestores (`reporting_phones` ou owner)
//    e retorna o relatório estruturado para exibição imediata no Dashboard.
// =============================================================================

import { createClient } from '@supabase/supabase-js';
import { campaignOptoutService } from '../services/campaigns/campaignOptoutService.js';
import { sendMessage } from '../services/baileys/sender.js';
import { getSessionId } from '../controllers/whatsappController.js';
import { Logger } from '../utils/logger.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const DIGEST_HOUR_BRT = Number(process.env.DAILY_DIGEST_HOUR_BRT || 19);
const DIGEST_MINUTE_BRT = Number(process.env.DAILY_DIGEST_MINUTE_BRT || 30);
const sentDigestByCompanyDay = new Set();

const getBrtDateParts = () => {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(now);
    const get = (t) => parts.find(p => p.type === t)?.value || '00';
    const rawH = Number(get('hour'));
    return {
        dateKey: `${get('year')}-${get('month')}-${get('day')}`,
        hour: rawH === 24 ? 0 : rawH,
        minute: Number(get('minute'))
    };
};

const normalizePhoneDigits = (raw) => String(raw || '').split('@')[0].replace(/\D/g, '');

/**
 * Executa auditoria completa + relatório do dia para uma empresa.
 * Pode ser chamada automaticamente às 19:30 BRT ou imediatamente via endpoint POST /campaigns/daily-digest/run.
 */
export const runDailyCampaignDigestForCompany = async (companyId, { sendToWhatsapp = true, hoursBack = 24 } = {}) => {
    if (!companyId) throw new Error('companyId obrigatório');
    const sinceIso = new Date(Date.now() - hoursBack * 60 * 60 * 1000).toISOString();
    const { dateKey } = getBrtDateParts();

    // 1. Busca campanhas + fluxos visuais + mensagens recebidas + opt-outs + leads prospectados
    const [{ data: campaigns }, { data: flows }, { data: recentIncoming }, { data: existingOptouts }, { data: prospectedCampLeads }, { data: prospectedFlowRuns }] = await Promise.all([
        supabase
            .from('campaigns')
            .select('id, name, status, ai_active, total_leads, processed_count, failed_count, stats, updated_at')
            .eq('company_id', companyId)
            .order('updated_at', { ascending: false })
            .limit(20),
        supabase
            .from('campaign_flows')
            .select('id, name, status, ai_active, metrics, updated_at')
            .eq('company_id', companyId)
            .neq('status', 'archived')
            .order('updated_at', { ascending: false })
            .limit(20),
        supabase
            .from('messages')
            .select('id, remote_jid, content, created_at, lead_id')
            .eq('company_id', companyId)
            .eq('from_me', false)
            .gte('created_at', sinceIso)
            .not('remote_jid', 'like', '%@g.us')
            .order('created_at', { ascending: false })
            .limit(600),
        supabase
            .from('campaign_optouts')
            .select('phone, status, reason')
            .eq('company_id', companyId)
            .eq('status', 'opted_out'),
        supabase
            .from('campaign_leads')
            .select('phone, campaign_id')
            .eq('company_id', companyId)
            .eq('status', 'sent')
            .order('sent_at', { ascending: false })
            .limit(2000),
        supabase
            .from('campaign_flow_runs')
            .select('phone, flow_id')
            .eq('company_id', companyId)
            .order('updated_at', { ascending: false })
            .limit(1000)
    ]);

    const optedOutSet = new Set();
    for (const o of (existingOptouts || [])) {
        for (const v of campaignOptoutService.normalizePhoneVariants(o.phone)) optedOutSet.add(v);
    }

    // Mapeia telefones prospectados (campanhas e fluxos) para vincular campaign_id/flow_id e não contaminar chats puramente orgânicos
    const prospectedByPhone = new Map();
    for (const cl of (prospectedCampLeads || [])) {
        for (const v of campaignOptoutService.normalizePhoneVariants(cl.phone)) {
            if (!prospectedByPhone.has(v)) prospectedByPhone.set(v, { campaignId: cl.campaign_id, flowId: null });
        }
    }
    for (const fr of (prospectedFlowRuns || [])) {
        for (const v of campaignOptoutService.normalizePhoneVariants(fr.phone)) {
            if (!prospectedByPhone.has(v)) prospectedByPhone.set(v, { campaignId: null, flowId: fr.flow_id });
        }
    }

    // Resolve eventuais @lid nas mensagens recebidas via identity_map (evita gravar LID numérico em campaign_optouts)
    const lidJids = Array.from(new Set(
        (recentIncoming || [])
            .map(m => String(m.remote_jid || ''))
            .filter(j => j.includes('@lid'))
    ));
    const lidToPhoneMap = new Map();
    if (lidJids.length > 0) {
        const { data: idMaps } = await supabase
            .from('identity_map')
            .select('lid_jid, phone_jid')
            .eq('company_id', companyId)
            .in('lid_jid', lidJids.slice(0, 300));
        for (const row of idMaps || []) {
            if (row.lid_jid && row.phone_jid) {
                lidToPhoneMap.set(row.lid_jid, normalizePhoneDigits(row.phone_jid));
            }
        }
    }

    // Agrupa mensagens recebidas por telefone real (descarta @lid sem mapeamento)
    const msgsByPhone = new Map();
    for (const m of recentIncoming || []) {
        const rawJid = String(m.remote_jid || '');
        const phone = rawJid.includes('@lid')
            ? (lidToPhoneMap.get(rawJid) || '')
            : normalizePhoneDigits(rawJid);
        if (!phone || phone.length < 10 || phone.length > 15) continue;
        if (!msgsByPhone.has(phone)) msgsByPhone.set(phone, []);
        msgsByPhone.get(phone).push(m);
    }

    // Mapeia telefones -> nomes de leads (incluindo variantes BR 8/9 dígitos)
    const allPhoneVariants = new Set();
    for (const p of msgsByPhone.keys()) {
        for (const v of campaignOptoutService.normalizePhoneVariants(p)) allPhoneVariants.add(v);
    }
    const leadInfoByPhone = new Map();
    if (allPhoneVariants.size > 0) {
        const { data: leadRows } = await supabase
            .from('leads')
            .select('id, name, phone')
            .eq('company_id', companyId)
            .in('phone', Array.from(allPhoneVariants).slice(0, 500));
        for (const l of leadRows || []) {
            for (const v of campaignOptoutService.normalizePhoneVariants(l.phone)) {
                leadInfoByPhone.set(v, { id: l.id, name: l.name || v });
            }
        }
    }

    const interestedLeads = [];
    const newlyOptedOutLeads = [];
    const politeOnlyLeads = [];

    for (const [phone, msgs] of msgsByPhone.entries()) {
        // Se existem campanhas/fluxos prospectados, prioriza auditar leads de prospecção (evita mover cliente orgânico de suporte)
        const prospectedMeta = prospectedByPhone.get(phone) || null;
        if (prospectedByPhone.size > 0 && !prospectedMeta) continue;

        const leadInfo = leadInfoByPhone.get(phone) || { id: msgs[0]?.lead_id || null, name: phone };
        const combinedText = msgs.map(m => String(m.content || '').trim()).filter(Boolean).slice(0, 5).join(' | ');
        const latestText = String(msgs[0]?.content || '').trim();

        let classification = 'polite';
        for (const m of msgs) {
            const txt = String(m.content || '').trim();
            if (!txt) continue;
            // Precedência: testa recusa ANTES de interesse na mesma mensagem
            if (campaignOptoutService.detectRefusalOrDisinterest(txt)) {
                classification = 'refusal';
                break;
            }
            if (campaignOptoutService.looksLikeExplicitInterest(txt)) {
                classification = 'interested';
                break;
            }
        }

        if (classification === 'refusal') {
            if (!optedOutSet.has(phone)) {
                await campaignOptoutService.markLeadOptedOut({
                    companyId,
                    campaignId: prospectedMeta?.campaignId || null,
                    flowId: prospectedMeta?.flowId || null,
                    leadId: leadInfo.id,
                    phone,
                    leadName: leadInfo.name,
                    reason: 'daily_audit_refusal',
                    lastMessage: latestText
                });
                for (const v of campaignOptoutService.normalizePhoneVariants(phone)) optedOutSet.add(v);
                newlyOptedOutLeads.push({
                    phone,
                    name: leadInfo.name,
                    lastMessage: latestText.slice(0, 140)
                });
            }
        } else if (classification === 'interested') {
            interestedLeads.push({
                phone,
                name: leadInfo.name,
                lastMessage: latestText.slice(0, 140),
                summary: combinedText.slice(0, 200)
            });
        } else {
            politeOnlyLeads.push({
                phone,
                name: leadInfo.name,
                lastMessage: latestText.slice(0, 100)
            });
        }
    }

    const activeCampaigns = [
        ...(campaigns || []).filter(c => c.ai_active !== false && c.status !== 'stopped' && c.status !== 'cancelled'),
        ...(flows || []).filter(f => f.ai_active !== false && ['active', 'paused'].includes(f.status)).map(f => ({
            id: f.id,
            name: `[Fluxo] ${f.name}`,
            status: f.status,
            stats: { sent: f.metrics?.enrolled || 0, total: f.metrics?.enrolled || 0, failed: 0 }
        }))
    ];
    const summaryText = [
        `📊 *RELATÓRIO DIÁRIO DE CAMPANHAS & ANTI-SPAM (${dateKey})*`,
        ``,
        `🟢 *Campanhas com IA Ativa:* ${activeCampaigns.length}`,
        ...activeCampaigns.slice(0, 5).map(c => {
            const sent = c.stats?.sent ?? c.processed_count ?? 0;
            const total = c.total_leads || c.stats?.total || 0;
            const failed = c.stats?.failed ?? c.failed_count ?? 0;
            return `• *${c.name}* (${c.status}): ${sent}/${total} enviados${failed > 0 ? ` | ${failed} falhas` : ''}`;
        }),
        ``,
        `🔥 *INTERESSE REAL (${interestedLeads.length}):*`,
        ...(interestedLeads.length > 0
            ? interestedLeads.slice(0, 12).map(l => `• *${l.name}* (${l.phone}): "${l.lastMessage}"`)
            : ['• Nenhum sinal forte de interesse detectado hoje.']),
        ``,
        `🚫 *MOVIDOS PARA LISTA DE CANCELADOS / SEM INTERESSE (${newlyOptedOutLeads.length}):*`,
        ...(newlyOptedOutLeads.length > 0
            ? newlyOptedOutLeads.slice(0, 12).map(l => `• ${l.name} (${l.phone}): "${l.lastMessage}"`)
            : ['• Nenhuma recusa/negativa detectada hoje.']),
        ``,
        `💬 *Respostas apenas por educação / neutras:* ${politeOnlyLeads.length}`,
        `🛡️ _Cadências de todos os leads cancelados foram encerradas automaticamente para proteger sua conta._`
    ].join('\n');

    let whatsappDeliveredTo = [];
    if (sendToWhatsapp) {
        try {
            const sessionId = await getSessionId(companyId);
            if (sessionId) {
                const { data: agents } = await supabase
                    .from('agents')
                    .select('tools_config')
                    .eq('company_id', companyId)
                    .eq('is_active', true);

                const targetPhones = new Set();
                for (const ag of agents || []) {
                    const list = ag.tools_config?.reporting_phones;
                    if (Array.isArray(list)) {
                        list.forEach(p => {
                            const clean = normalizePhoneDigits(p);
                            if (clean.length >= 10) targetPhones.add(clean);
                        });
                    }
                }

                // Fallback: se nenhum agente tiver reporting_phones, usa telefone principal da empresa (companies.phone)
                if (targetPhones.size === 0) {
                    const { data: compRow } = await supabase
                        .from('companies')
                        .select('phone')
                        .eq('id', companyId)
                        .maybeSingle();
                    const ownPhone = normalizePhoneDigits(compRow?.phone);
                    if (ownPhone.length >= 10) targetPhones.add(ownPhone);
                }

                for (const targetPhone of targetPhones) {
                    try {
                        await sendMessage({
                            sessionId,
                            companyId,
                            to: targetPhone,
                            type: 'text',
                            content: summaryText,
                            origin: 'system',
                            timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, skip_presence: true }
                        });
                        whatsappDeliveredTo.push(targetPhone);
                    } catch (singleErr) {
                        console.warn(`⚠️ [DAILY DIGEST] Falha ao enviar resumo para gestor ${targetPhone}:`, singleErr?.message || singleErr);
                    }
                }
            }
        } catch (wppErr) {
            console.warn(`⚠️ [DAILY DIGEST] Falha ao enviar resumo no WhatsApp da empresa ${companyId}:`, wppErr.message);
        }
    }

    return {
        date: dateKey,
        activeCampaignsCount: activeCampaigns.length,
        interestedLeads,
        newlyOptedOutLeads,
        politeOnlyCount: politeOnlyLeads.length,
        whatsappDeliveredTo,
        summaryText
    };
};

export const startDailyCampaignDigestWorker = () => {
    console.log(`[INFO] [DAILY DIGEST] Relatório Diário Anti-Spam ativo (disparo automático às ${String(DIGEST_HOUR_BRT).padStart(2, '0')}:${String(DIGEST_MINUTE_BRT).padStart(2, '0')} BRT).`);

    const iv = setInterval(async () => {
        try {
            const { dateKey, hour, minute } = getBrtDateParts();
            if (hour !== DIGEST_HOUR_BRT || minute < DIGEST_MINUTE_BRT || minute > DIGEST_MINUTE_BRT + 10) return;

            const [{ data: companies }, { data: flowCompanies }] = await Promise.all([
                supabase
                    .from('campaigns')
                    .select('company_id')
                    .neq('status', 'cancelled')
                    .neq('status', 'stopped')
                    .neq('ai_active', false),
                supabase
                    .from('campaign_flows')
                    .select('company_id')
                    .in('status', ['active', 'paused'])
                    .neq('ai_active', false)
            ]);

            const uniqueCompanyIds = Array.from(new Set([
                ...(companies || []).map(c => c.company_id),
                ...(flowCompanies || []).map(f => f.company_id)
            ].filter(Boolean)));
            const getRedisClient = (await import('../services/redisClient.js')).default;
            const redis = getRedisClient();
            for (const cid of uniqueCompanyIds) {
                const dedupKey = `${cid}:${dateKey}`;
                if (sentDigestByCompanyDay.has(dedupKey)) continue;
                if (redis && redis.status === 'ready') {
                    try {
                        const locked = await redis.set(`lock:daily_digest:${dedupKey}`, '1', 'EX', 86400, 'NX');
                        if (locked !== 'OK') {
                            sentDigestByCompanyDay.add(dedupKey);
                            continue;
                        }
                    } catch {}
                }
                sentDigestByCompanyDay.add(dedupKey);

                await runDailyCampaignDigestForCompany(cid, { sendToWhatsapp: true, hoursBack: 24 });
            }

            // Mantém o Set compacto
            if (sentDigestByCompanyDay.size > 500) sentDigestByCompanyDay.clear();
        } catch (err) {
            Logger.error('daily_digest', 'Erro no ciclo do relatório diário', { error: err.message });
        }
    }, 5 * 60 * 1000).unref();
};
