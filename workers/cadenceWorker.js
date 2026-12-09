// =============================================================================
// 📆 CADENCE WORKER — Cadências Multi-Dias de Campanhas (Dia 0, 2, 4, 6, 7...)
// =============================================================================
// Roda a cada 2 minutos. Envia o próximo passo da cadência para leads que ainda
// NÃO responderam e NÃO foram descartados.
// Se o lead responder a qualquer momento, a cadência é encerrada ('replied') e
// a IA assume 100% do atendimento.
// =============================================================================

import { createClient } from '@supabase/supabase-js';
import { Logger } from '../utils/logger.js';
import { resolveSpintax } from '../utils/spintax.js';
import { whatsappGateway } from '../services/gateway/whatsappGateway.js';
import { aiStateStore } from '../services/ai/aiStateStore.js';
import { leadTracker } from '../services/tracking/leadTracker.js';
import { campaignOptoutService } from '../services/campaigns/campaignOptoutService.js';
import getRedisClient from '../services/redisClient.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const FIRST_RUN_DELAY_MS = 40 * 1000;
const CADENCE_INTERVAL_MS = 2 * 60 * 1000;
let isRunning = false;

const getTimeGreeting = (timezone = 'America/Sao_Paulo') => {
    try {
        const h = parseInt(
            new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hour12: false }).format(new Date()),
            10
        );
        const h24 = h === 24 ? 0 : h;
        if (h24 >= 5 && h24 < 12) return 'Bom dia';
        if (h24 >= 12 && h24 < 18) return 'Boa tarde';
        return 'Boa noite';
    } catch {
        return 'Olá';
    }
};

const isInsideScheduleWindow = (windowCfg) => {
    if (!windowCfg || windowCfg.enabled !== true) return true;
    try {
        const tz = windowCfg.timezone || 'America/Sao_Paulo';
        const now = new Date();
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            hour: 'numeric',
            minute: 'numeric',
            weekday: 'short',
            hour12: false
        }).formatToParts(now);
        const get = (t) => parts.find(p => p.type === t)?.value || '';
        const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const day = weekdayMap[get('weekday')];
        if (Array.isArray(windowCfg.daysOfWeek) && windowCfg.daysOfWeek.length > 0 && !windowCfg.daysOfWeek.includes(day)) {
            return false;
        }
        const h = parseInt(get('hour'), 10);
        const h24 = h === 24 ? 0 : h;
        const currMin = h24 * 60 + (parseInt(get('minute'), 10) || 0);
        const toMin = (s) => {
            const [hh, mm] = String(s || '00:00').split(':').map(n => parseInt(n, 10) || 0);
            return hh * 60 + mm;
        };
        return currMin >= toMin(windowCfg.startHour || '08:00') && currMin < toMin(windowCfg.endHour || '19:30');
    } catch {
        return true;
    }
};

const renderCadenceText = (template, leadName, variables = {}, timezone = 'America/Sao_Paulo') => {
    const cleanName = String(leadName || '').trim();
    const firstName = cleanName ? cleanName.split(/\s+/)[0] : '';
    const greeting = getTimeGreeting(timezone);

    let text = String(template || '');
    text = text
        .replace(/\{\{\s*saudacao\s*\}\}/gi, greeting)
        .replace(/\{\{\s*saudacao_lower\s*\}\}/gi, greeting.toLowerCase())
        .replace(/\{\{\s*primeiro_nome\s*\}\}/gi, firstName || 'tudo bem')
        .replace(/\{\{\s*nome\s*\}\}/gi, cleanName || firstName || '');

    if (variables && typeof variables === 'object') {
        for (const [k, v] of Object.entries(variables)) {
            const safeKey = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            text = text.replace(new RegExp(`\\{\\{\\s*${safeKey}\\s*\\}\\}`, 'gi'), String(v ?? ''));
        }
    }

    return resolveSpintax(text).trim();
};

const runCadenceCheck = async () => {
    if (isRunning) return;
    isRunning = true;

    const redis = getRedisClient();
    let redisLockAcquired = false;
    if (redis && redis.status === 'ready') {
        try {
            const ok = await redis.set('lock:cadence_worker', '1', 'EX', 110, 'NX');
            if (ok !== 'OK') {
                isRunning = false;
                return;
            }
            redisLockAcquired = true;
        } catch {}
    }

    try {
        const nowIso = new Date().toISOString();

        const { data: dueEnrollments, error } = await supabase
            .from('campaign_cadence_enrollments')
            .select('*, campaigns(name, status, ai_active, warmup_config, cadence_config, enable_ai_followup, followup_agent_id, ai_window_days)')
            .eq('status', 'active')
            .lte('next_send_at', nowIso)
            .order('next_send_at', { ascending: true })
            .limit(40);

        if (error) {
            // Se a tabela ainda não foi migrada no Supabase, silencia sem quebrar o processo
            if (!String(error.message || '').includes('does not exist')) {
                Logger.error('cadence', 'Erro ao consultar cadências vencidas', { error: error.message });
            }
            return;
        }

        if (!dueEnrollments || dueEnrollments.length === 0) return;

        for (const enr of dueEnrollments) {
            const campaign = Array.isArray(enr.campaigns) ? enr.campaigns[0] : enr.campaigns;
            if (!campaign || campaign.status === 'cancelled' || campaign.status === 'stopped' || campaign.ai_active === false) {
                await supabase
                    .from('campaign_cadence_enrollments')
                    .update({ status: 'cancelled', next_send_at: null, updated_at: new Date().toISOString() })
                    .eq('id', enr.id);
                continue;
            }
            if (campaign.status === 'paused') {
                // Reagenda +1h para não travar a fila enquanto a campanha estiver pausada
                await supabase
                    .from('campaign_cadence_enrollments')
                    .update({ next_send_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(), updated_at: new Date().toISOString() })
                    .eq('id', enr.id);
                continue;
            }

            const steps = Array.isArray(enr.cadence_steps) ? enr.cadence_steps : [];
            const stepIndex = Number(enr.current_step_index || 1);
            const currentStep = steps[stepIndex];

            if (!currentStep) {
                await supabase
                    .from('campaign_cadence_enrollments')
                    .update({ status: 'completed', updated_at: new Date().toISOString() })
                    .eq('id', enr.id);
                continue;
            }

            // 1. Checa janela de horário da campanha
            const scheduleWindow = campaign.warmup_config?.scheduleWindow;
            if (!isInsideScheduleWindow(scheduleWindow)) {
                const retryAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
                await supabase
                    .from('campaign_cadence_enrollments')
                    .update({ next_send_at: retryAt, updated_at: new Date().toISOString() })
                    .eq('id', enr.id);
                continue;
            }

            // 2. Valida se o lead já respondeu ou foi descartado desde o último envio
            const cleanPhone = String(enr.phone || '').replace(/\D/g, '');
            const jidVariants = [
                `${cleanPhone}@s.whatsapp.net`,
                ...(cleanPhone.startsWith('55') && cleanPhone.length === 13 && cleanPhone[4] === '9'
                    ? [`${cleanPhone.slice(0, 4)}${cleanPhone.slice(5)}@s.whatsapp.net`]
                    : []),
                ...(cleanPhone.startsWith('55') && cleanPhone.length === 12
                    ? [`${cleanPhone.slice(0, 4)}9${cleanPhone.slice(4)}@s.whatsapp.net`]
                    : [])
            ];

            if (enr.last_sent_at) {
                // Inclui @lid associados via identity_map para detectar resposta mesmo quando veio via LID
                const allReplyJids = new Set(jidVariants);
                try {
                    const { data: lidRows } = await supabase
                        .from('identity_map')
                        .select('lid_jid')
                        .eq('company_id', enr.company_id)
                        .in('phone_jid', jidVariants);
                    for (const r of (lidRows || [])) {
                        if (r.lid_jid) allReplyJids.add(r.lid_jid);
                    }
                } catch {}

                const { data: replyRow } = await supabase
                    .from('messages')
                    .select('id')
                    .eq('company_id', enr.company_id)
                    .in('remote_jid', Array.from(allReplyJids))
                    .eq('from_me', false)
                    .gt('created_at', enr.last_sent_at)
                    .limit(1)
                    .maybeSingle();

                if (replyRow) {
                    await supabase
                        .from('campaign_cadence_enrollments')
                        .update({ status: 'replied', replied_at: new Date().toISOString(), updated_at: new Date().toISOString() })
                        .eq('id', enr.id);
                    console.log(`💬 [CADENCE] Lead ${cleanPhone} já respondeu. Encerrando cadência fria para IA conduzir.`);
                    continue;
                }
            }

            // 2.0 Checa Lista de Cancelados (campaign_optouts) + Auditoria retroativa do histórico de conversa
            const activeOptout = await campaignOptoutService.getActiveOptout(enr.company_id, cleanPhone, { campaignId: enr.campaign_id });
            if (activeOptout) {
                await supabase
                    .from('campaign_cadence_enrollments')
                    .update({ status: 'discarded', discard_reason: `Opt-out ativo (${activeOptout.reason})`, next_send_at: null, updated_at: new Date().toISOString() })
                    .eq('id', enr.id);
                continue;
            }
            const histAudit = await campaignOptoutService.auditHistoryForRefusal(enr.company_id, cleanPhone, {
                campaignId: enr.campaign_id,
                leadId: enr.lead_id,
                leadName: enr.lead_name
            });
            if (histAudit.refused) {
                console.log(`🚫 [CADENCE ANTI-SPAM] Recusa detectada no histórico de ${cleanPhone}. Cadência cancelada e lead movido para Lista de Cancelados.`);
                continue;
            }

            if (enr.lead_id) {
                const { data: leadRow } = await supabase
                    .from('leads')
                    .select('tags, bot_status')
                    .eq('id', enr.lead_id)
                    .maybeSingle();
                const tags = Array.isArray(leadRow?.tags) ? leadRow.tags : [];
                if (tags.includes('DESCARTADO_IA') || tags.includes('OPT_OUT') || leadRow?.bot_status === 'off') {
                    await supabase
                        .from('campaign_cadence_enrollments')
                        .update({ status: 'discarded', discard_reason: 'Lead marcado como DESCARTADO_IA / OPT_OUT / bot_status off', updated_at: new Date().toISOString() })
                        .eq('id', enr.id);
                    continue;
                }
            }

            // 3. Renderiza e envia o passo atual da cadência (+ blocos extras se configurados)
            const tz = scheduleWindow?.timezone || 'America/Sao_Paulo';
            const finalText = renderCadenceText(currentStep.message, enr.lead_name, enr.variables, tz);
            const stepBlocks = Array.isArray(currentStep.blocks) ? currentStep.blocks : [];
            let activeSessionId = enr.session_id;
            if (!activeSessionId) {
                const { getSessionId } = await import('../controllers/whatsappController.js');
                activeSessionId = await getSessionId(enr.company_id);
            }
            if ((!finalText && stepBlocks.length === 0) || !activeSessionId) {
                await supabase
                    .from('campaign_cadence_enrollments')
                    .update({
                        status: 'cancelled',
                        discard_reason: (!finalText && stepBlocks.length === 0) ? 'Mensagem do passo vazia' : 'Sem sessão WhatsApp ativa',
                        next_send_at: null,
                        updated_at: new Date().toISOString()
                    })
                    .eq('id', enr.id);
                continue;
            }

            try {
                if (finalText) {
                    await whatsappGateway.sendText({
                        sessionId: activeSessionId,
                        companyId: enr.company_id,
                        to: `${cleanPhone}@s.whatsapp.net`,
                        text: finalText,
                        origin: 'campaign'
                    });
                }

                if (stepBlocks.length > 0) {
                    await campaignOptoutService.sendCampaignSequenceBlocks({
                        sessionId: activeSessionId,
                        companyId: enr.company_id,
                        to: `${cleanPhone}@s.whatsapp.net`,
                        blocks: stepBlocks,
                        renderTextFn: (raw) => renderCadenceText(raw, enr.lead_name, enr.variables, tz),
                        origin: 'campaign'
                    });
                }

                // 🎯 [LEAD TRACKER O(1)] Atualiza contexto da cadência/campanha em RAM + Redis
                leadTracker.upsertLeadContext(enr.company_id, {
                    lead_id: enr.lead_id || null,
                    lead_name: enr.lead_name || null,
                    phone: cleanPhone,
                    jid: `${cleanPhone}@s.whatsapp.net`,
                    session_id: activeSessionId,
                    campaign_id: enr.campaign_id,
                    campaign_name: campaign.name || 'Cadência',
                    cadence_id: enr.id,
                    agent_id: campaign.followup_agent_id || null,
                    ai_authorized: campaign.enable_ai_followup !== false,
                    source: 'campaign_cadence',
                    offer_context: finalText
                });

                // Renova passe de IA (TTL longo 365d — só para no STOP explícito)
                if (campaign.enable_ai_followup !== false) {
                    await Promise.all([
                        aiStateStore.authorizeLead(enr.company_id, cleanPhone, {
                            source: 'campaign_cadence',
                            campaignId: enr.campaign_id,
                            campaignName: campaign.name || 'Cadência',
                            agentId: campaign.followup_agent_id || null,
                            offerContext: finalText,
                            ttlSeconds: 365 * 86400
                        }),
                        aiStateStore.appendSessionTurn(enr.company_id, cleanPhone, 'model', finalText)
                    ]);
                }

                // 4. Calcula o próximo passo ou conclui a cadência
                const nextIndex = stepIndex + 1;
                const nextStep = steps[nextIndex];
                const nowMs = Date.now();

                if (nextStep) {
                    const currOffset = Number(currentStep.day_offset || 0);
                    const nextOffset = Number(nextStep.day_offset || currOffset + 2);
                    const deltaDays = Math.max(1, nextOffset - currOffset);
                    const nextSendAt = new Date(nowMs + deltaDays * 24 * 60 * 60 * 1000).toISOString();

                    await supabase
                        .from('campaign_cadence_enrollments')
                        .update({
                            current_step_index: nextIndex,
                            last_sent_at: new Date(nowMs).toISOString(),
                            next_send_at: nextSendAt,
                            updated_at: new Date(nowMs).toISOString()
                        })
                        .eq('id', enr.id);

                    console.log(`📆 [CADENCE] Dia ${currOffset} ("${currentStep.label || `Passo ${stepIndex + 1}`}") enviado para ${cleanPhone}. Próximo: Dia ${nextOffset} em ${nextSendAt}.`);
                } else {
                    await supabase
                        .from('campaign_cadence_enrollments')
                        .update({
                            current_step_index: nextIndex,
                            last_sent_at: new Date(nowMs).toISOString(),
                            status: 'completed',
                            next_send_at: null,
                            updated_at: new Date(nowMs).toISOString()
                        })
                        .eq('id', enr.id);

                    console.log(`🏁 [CADENCE] Último passo (Dia ${currentStep.day_offset}) enviado para ${cleanPhone}. Cadência concluída.`);
                }

                // Pequeno delay anti-ban entre disparos de cadência no mesmo ciclo
                await new Promise(r => setTimeout(r, 8000));
            } catch (sendErr) {
                Logger.warn('cadence', `Falha ao enviar cadência para ${cleanPhone}`, { error: sendErr.message }, enr.company_id);
                const retryAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
                await supabase
                    .from('campaign_cadence_enrollments')
                    .update({ next_send_at: retryAt, updated_at: new Date().toISOString() })
                    .eq('id', enr.id);
            }
        }
    } catch (e) {
        Logger.error('cadence', 'Erro geral no Cadence Worker', { error: e.message });
    } finally {
        isRunning = false;
        if (redisLockAcquired && redis && redis.status === 'ready') {
            await redis.del('lock:cadence_worker').catch(() => {});
        }
    }
};

export const startCadenceWorker = () => {
    console.log(`📆 [CADENCE] Worker de Cadências Multi-Dias iniciado (ciclo 2 min).`);
    const bootTimer = setTimeout(() => {
        runCadenceCheck();
        const iv = setInterval(runCadenceCheck, CADENCE_INTERVAL_MS);
        if (typeof iv.unref === 'function') iv.unref();
    }, FIRST_RUN_DELAY_MS);
    if (typeof bootTimer.unref === 'function') bootTimer.unref();
};
