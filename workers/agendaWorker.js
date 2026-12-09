
import cron from 'node-cron';
import { createClient } from "@supabase/supabase-js";
import { sendMessage } from '../services/baileys/sender.js';
import { getSessionId } from '../controllers/whatsappController.js';
import { sessions } from '../services/baileys/connection.js'; 
import getRedisClient from '../services/redisClient.js'; 

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const cleanPhone = (phone) => {
    if(!phone) return null;
    let p = phone.replace(/\D/g, '');
    // Tratamento BR básico
    if (p.length >= 10 && p.length <= 11 && !p.startsWith('55')) {
        p = '55' + p;
    }
    return p;
};

// Helper para resolver qual sessão usar (Preferência > Fallback)
const resolveSession = async (companyId, preferredSessionId) => {
    // 1. Tenta a preferida se estiver online na RAM
    if (preferredSessionId) {
        const session = sessions.get(preferredSessionId);
        if (session?.sock) return preferredSessionId;
    }
    // 2. Fallback: Pega qualquer uma conectada no banco
    return await getSessionId(companyId);
};

// Helper de Replace de Variáveis
// FIX: Agora aceita 'rule' para pegar defaults configurados no Frontend e TIMEZONE
const formatMessage = (template, app, rule, recipientName, recipientPhone) => {
    if (!template) return "";
    
    const dateObj = new Date(app.start_time);
    
    // FIX DE HORÁRIO: Usa o timezone configurado ou padrão SP
    const timeZone = rule?.timezone || 'America/Sao_Paulo';

    const dateStr = new Intl.DateTimeFormat('pt-BR', { 
        day: '2-digit', 
        month: '2-digit', 
        timeZone 
    }).format(dateObj);

    const timeStr = new Intl.DateTimeFormat('pt-BR', { 
        hour: '2-digit', 
        minute: '2-digit', 
        timeZone 
    }).format(dateObj);

    // Prioridade: Dado do Evento > Dado da Configuração Global > Fallback
    const location = app.event_location_details || rule?.event_location_details || app.category || 'Online';
    const link = app.meet_link || rule?.meeting_url || '';
    const companyName = app.companies?.name || '';

    return template
        .replace(/\[nome_do_lead\]/g, recipientName || 'Cliente')
        .replace(/\[lead_name\]/g, recipientName || 'Cliente')
        .replace(/\[lead_phone\]/g, recipientPhone || '')
        .replace(/\[data\]/g, dateStr)
        .replace(/\[hora\]/g, timeStr)
        .replace(/\[local\]/g, location) 
        .replace(/\[link_reuniao\]/g, link)
        .replace(/\[link\]/g, link) 
        .replace(/\[empresa\]/g, companyName);
};

const processReminders = async () => {
    const redis = getRedisClient();
    const LOCK_KEY = 'worker:agenda:lock';
    // TTL Ajustado: 180s para suportar delays anti-ban sem expiração prematura
    const LOCK_TTL = 180;
    let lockAcquired = false;

    try {
        // Mutex Distribuído (Redis)
        if (redis) {
            const acquired = await redis.set(LOCK_KEY, 'LOCKED', 'EX', LOCK_TTL, 'NX');
            if (!acquired) return; // Já tem outro worker rodando (não libera lock alheio no finally)
            lockAcquired = true;
        }

        const now = new Date();
        // Janela de 7 dias para suportar regras de lembrete configuradas em 'days' (ex: 2 dias antes)
        const reminderHorizon = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

        // ============================================================
        // FLUXO 1: CONFIRMAÇÕES PENDENTES (ON_BOOKING)
        // Busca agendamentos recentes que ainda não tiveram aviso de confirmação enviado.
        // ============================================================
        
        // Janela de busca: últimas 24h (para garantir que pegue mesmo se o server ficou off um tempo)
        const lookbackWindow = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        
        const { data: newBookings } = await supabase
            .from('appointments')
            .select(`
                *,
                leads (id, name, phone),
                companies (name),
                availability_rules (notification_config, meeting_url, event_location_details, timezone)
            `)
            .eq('confirmation_sent', false) // CRÍTICO: Ainda não enviado
            .gte('created_at', lookbackWindow.toISOString()) 
            .neq('status', 'cancelled'); // Ignora cancelados

        if (newBookings && newBookings.length > 0) {
            console.log(`📅 [Agenda Worker] Processando ${newBookings.length} confirmações pendentes.`);
            
            for (const app of newBookings) {
                if (redis && lockAcquired) await redis.expire(LOCK_KEY, LOCK_TTL).catch(() => {});
                // A. Resolver Configuração (Prioridade: Custom > Regra de Disponibilidade)
                let config = app.custom_notification_config;
                let ruleData = app.availability_rules; // Pega dados da regra (Link/Local/Timezone)
                
                if (!config && ruleData?.notification_config) {
                    config = ruleData.notification_config;
                }
                
                // Fallback: Busca regra padrão ativa da empresa se não achou no join
                if (!config) {
                     const { data: rules } = await supabase.from('availability_rules')
                        .select('notification_config, meeting_url, event_location_details, timezone')
                        .eq('company_id', app.company_id)
                        .eq('is_active', true)
                        .limit(1);
                     
                     if (rules && rules.length > 0) {
                        config = rules[0].notification_config;
                        ruleData = rules[0];
                     }
                }

                // Se não tiver config ou notificações desativadas no evento, marca como enviado para sair da fila
                if (!config || app.send_notifications === false) {
                    await supabase.from('appointments').update({ confirmation_sent: true }).eq('id', app.id);
                    continue;
                }

                // B. Resolver Sessão
                const sessionId = await resolveSession(app.company_id, config.sending_session_id);
                if (!sessionId) {
                    // Sem sessão online. Pula este ciclo e tenta no próximo (não marca confirmation_sent).
                    // Isso garante retry automático.
                    continue;
                }

                // C. Construir Lista de Destinatários (Lead + Convidados)
                const recipients = [];
                // 1. Lead Principal
                if (app.leads?.phone) {
                    const { data: contactData } = await supabase.from('contacts').select('jid').eq('phone', app.leads.phone).eq('company_id', app.company_id).maybeSingle();
                    recipients.push({ name: app.leads.name, phone: app.leads.phone, jid: contactData?.jid });
                }
                // 2. Convidados Manuais (JSONB)
                if (app.guests && Array.isArray(app.guests)) {
                    for (const g of app.guests) {
                        const p = cleanPhone(g.phone);
                        if (p && !recipients.find(r => cleanPhone(r.phone) === p)) {
                            const { data: guestContact } = await supabase.from('contacts').select('jid').eq('phone', p).eq('company_id', app.company_id).maybeSingle();
                            recipients.push({ name: g.name, phone: g.phone, jid: guestContact?.jid });
                        }
                    }
                }

                // D. Disparos

                // --- 1. Para Clientes/Convidados (On Booking) ---
                if (app.origin === 'public_link') {
                    const leadTrigger = config.lead_notifications?.find(n => n.type === 'on_booking' && n.active);
                    if (leadTrigger && recipients.length > 0) {
                         for (const r of recipients) {
                             const phone = cleanPhone(r.phone);
                             if(phone) {
                                 const toJid = r.jid || `${phone}@s.whatsapp.net`;
                                 const msg = formatMessage(leadTrigger.template, app, ruleData, r.name, r.phone);
                                 await sendMessage({ 
                                     sessionId, 
                                     to: toJid, 
                                     type: 'text', 
                                     content: msg, 
                                     companyId: app.company_id 
                                 }).catch(e => console.error(`[Agenda] Falha envio para ${phone}:`, e.message));
                             }
                         }
                    }
                }

                // --- 2. Para Admin (On Booking) ---
                const adminTrigger = config.admin_notifications?.find(n => n.type === 'on_booking' && n.active);
                if (adminTrigger && config.admin_phone) {
                    const adminPhone = cleanPhone(config.admin_phone);
                    if (adminPhone) {
                        const mainLeadName = app.leads?.name || recipients[0]?.name || 'Cliente';
                        const msg = formatMessage(adminTrigger.template, app, ruleData, mainLeadName, app.leads?.phone || '');
                        
                        await sendMessage({ 
                            sessionId, 
                            to: `${adminPhone}@s.whatsapp.net`, 
                            type: 'text', 
                            content: msg, 
                            companyId: app.company_id 
                        }).catch(e => console.error(`[Agenda] Falha envio admin:`, e.message));
                    }
                }

                // E. Conclusão: Marca como processado
                await supabase.from('appointments').update({ confirmation_sent: true }).eq('id', app.id);
            }
        }

        // ============================================================
        // FLUXO 2: LEMBRETES PROGRAMADOS (BEFORE_EVENT) — v2.0 MULTI-DISPARO
        // ============================================================
        // PROBLEMA ORIGINAL: reminder_sent=true no 1º disparo bloqueava os próximos.
        // SOLUÇÃO (zero SQL): usa o campo JSONB custom_notification_config (já existente)
        // como "state bag" em uma sub-chave "_sent_rule_ids". Registra cada ID de regra
        // já disparada. Só seta reminder_sent=true quando TODAS as regras forem cumpridas.
        // ============================================================
        const { data: reminders } = await supabase
            .from('appointments')
            .select(`
                *,
                leads (id, name, phone),
                companies (name),
                availability_rules (notification_config, meeting_url, event_location_details, timezone)
            `)
            .eq('status', 'confirmed')
            .eq('reminder_sent', false)
            .eq('send_notifications', true)
            .gte('start_time', now.toISOString())
            .lte('start_time', reminderHorizon.toISOString());

        if (reminders && reminders.length > 0) {
            for (const app of reminders) {
                if (redis && lockAcquired) await redis.expire(LOCK_KEY, LOCK_TTL).catch(() => {});
                let config = app.custom_notification_config;
                let ruleData = app.availability_rules;

                if (!config?.lead_notifications && ruleData?.notification_config) {
                    config = ruleData.notification_config;
                }

                if (!config?.lead_notifications) {
                    const { data: rules } = await supabase.from('availability_rules')
                        .select('notification_config, meeting_url, event_location_details, timezone')
                        .eq('company_id', app.company_id)
                        .limit(1);
                    if (rules && rules.length > 0) {
                        config = rules[0].notification_config;
                        ruleData = rules[0];
                    }
                }

                const recipients = [];
                // 1. Lead Principal
                if (app.leads?.phone) {
                    const { data: contactData } = await supabase.from('contacts').select('jid').eq('phone', app.leads.phone).eq('company_id', app.company_id).maybeSingle();
                    recipients.push({ name: app.leads.name, phone: app.leads.phone, jid: contactData?.jid });
                }
                // 2. Convidados Manuais
                if (app.guests && Array.isArray(app.guests)) {
                    for (const g of app.guests) {
                        const p = cleanPhone(g.phone);
                        if (p && !recipients.find(r => cleanPhone(r.phone) === p)) {
                            const { data: guestContact } = await supabase.from('contacts').select('jid').eq('phone', p).eq('company_id', app.company_id).maybeSingle();
                            recipients.push({ name: g.name, phone: g.phone, jid: guestContact?.jid });
                        }
                    }
                }

                if (!config || !config.lead_notifications || recipients.length === 0) continue;

                const leadReminders = (config.lead_notifications || []).filter(n => n.type === 'before_event' && n.active);
                const adminReminders = (config.admin_notifications || []).filter(n => n.type === 'before_event' && n.active);
                // Lembretes before_event liberados para eventos internos, IA, fluxo e link público (quando houver destinatário)
                if (leadReminders.length === 0 && adminReminders.length === 0) continue;

                const stateConfig = app.custom_notification_config || {};
                const sentRuleIds = new Set(stateConfig._sent_rule_ids || []);

                const appTime = new Date(app.start_time).getTime();
                const timeUntil = appTime - now.getTime();
                if (timeUntil <= 0) continue;

                let firedAnyRuleThisCycle = false;

                for (const rule of leadReminders) {
                    const ruleId = rule.id || `rule_${rule.type}_${rule.time_amount}_${rule.time_unit}`;
                    if (sentRuleIds.has(ruleId)) continue;

                    let ruleTimeMs = 0;
                    const amount = Number(rule.time_amount);
                    if (rule.time_unit === 'minutes') ruleTimeMs = amount * 60 * 1000;
                    else if (rule.time_unit === 'hours')   ruleTimeMs = amount * 60 * 60 * 1000;
                    else if (rule.time_unit === 'days')    ruleTimeMs = amount * 24 * 60 * 60 * 1000;

                    if (ruleTimeMs > 0 && timeUntil <= ruleTimeMs) {
                        const sessionId = await resolveSession(app.company_id, config.sending_session_id);
                        if (!sessionId) continue;

                        let sentCount = 0;
                        for (const r of recipients) {
                            const leadPhone = cleanPhone(r.phone);
                            if (!leadPhone) continue;
                            
                            const toJid = r.jid || `${leadPhone}@s.whatsapp.net`;
                            const msg = formatMessage(rule.template, app, ruleData, r.name, r.phone);
                            try {
                                await sendMessage({
                                    sessionId,
                                    to: toJid,
                                    type: 'text',
                                    content: msg,
                                    companyId: app.company_id
                                });
                                sentCount++;
                                await new Promise(res => setTimeout(res, Math.random() * 2000 + 1000));
                            } catch (sendError) {
                                console.error(`❌ [Agenda] Falha envio lembrete ${leadPhone}:`, sendError.message);
                            }
                        }

                        if (sentCount > 0) {
                            sentRuleIds.add(ruleId);
                            firedAnyRuleThisCycle = true;

                            if (app.leads?.id) {
                                await supabase.from('lead_activities').insert({
                                    company_id: app.company_id,
                                    lead_id: app.leads.id,
                                    type: 'log',
                                    content: `⏰ Lembrete automático enviado para ${sentCount} participante(s) [Regra: ${amount} ${rule.time_unit} antes].`,
                                    created_by: app.user_id,
                                    created_at: new Date()
                                });
                            }

                            console.log(`✅ [Agenda] Regra "${ruleId}" disparada para appointment ${app.id}.`);
                        }
                    }
                }

                // Lembretes before_event para o Admin
                if (adminReminders.length > 0 && config.admin_phone) {
                    const adminPhone = cleanPhone(config.admin_phone);
                    if (adminPhone) {
                        for (const rule of adminReminders) {
                            const ruleId = `admin_${rule.id || `${rule.time_amount}_${rule.time_unit}`}`;
                            if (sentRuleIds.has(ruleId)) continue;

                            let ruleTimeMs = 0;
                            const amount = Number(rule.time_amount);
                            if (rule.time_unit === 'minutes') ruleTimeMs = amount * 60 * 1000;
                            else if (rule.time_unit === 'hours')   ruleTimeMs = amount * 60 * 60 * 1000;
                            else if (rule.time_unit === 'days')    ruleTimeMs = amount * 24 * 60 * 60 * 1000;

                            if (ruleTimeMs > 0 && timeUntil <= ruleTimeMs) {
                                const sessionId = await resolveSession(app.company_id, config.sending_session_id);
                                if (!sessionId) continue;
                                const mainLeadName = app.leads?.name || recipients[0]?.name || 'Cliente';
                                const msg = formatMessage(rule.template, app, ruleData, mainLeadName, app.leads?.phone || '');
                                try {
                                    await sendMessage({
                                        sessionId,
                                        to: `${adminPhone}@s.whatsapp.net`,
                                        type: 'text',
                                        content: msg,
                                        companyId: app.company_id
                                    });
                                    sentRuleIds.add(ruleId);
                                    firedAnyRuleThisCycle = true;
                                } catch (sendError) {
                                    console.error(`❌ [Agenda] Falha lembrete admin:`, sendError.message);
                                }
                            }
                        }
                    }
                }

                // Persiste o state bag atualizado se houve algum disparo
                if (firedAnyRuleThisCycle) {
                    const updatedStateConfig = {
                        ...stateConfig,
                        _sent_rule_ids: [...sentRuleIds]
                    };

                    // Verifica se TODAS as regras antes do evento (lead + admin) foram disparadas
                    const allLeadFired = leadReminders.every(rule => {
                        const ruleId = rule.id || `rule_${rule.type}_${rule.time_amount}_${rule.time_unit}`;
                        return sentRuleIds.has(ruleId);
                    });
                    const hasAdminTarget = Boolean(config.admin_phone && cleanPhone(config.admin_phone));
                    const allAdminFired = !hasAdminTarget || adminReminders.every(rule => {
                        const ruleId = `admin_${rule.id || `${rule.time_amount}_${rule.time_unit}`}`;
                        return sentRuleIds.has(ruleId);
                    });
                    const allRuleFired = allLeadFired && allAdminFired;

                    // Se todas as regras já foram disparadas, seta reminder_sent=true definitivamente
                    await supabase.from('appointments').update({
                        custom_notification_config: updatedStateConfig,
                        reminder_sent: allRuleFired
                    }).eq('id', app.id).eq('company_id', app.company_id);

                    if (allRuleFired) {
                        console.log(`🏁 [Agenda] Todos os lembretes do appointment ${app.id} foram enviados. reminder_sent=true.`);
                    } else {
                        console.log(`⏳ [Agenda] Appointment ${app.id} ainda tem lembretes pendentes. reminder_sent permanece false.`);
                    }
                }
            }
        }

    } catch (e) {
        console.error("❌ [Agenda Worker] Falha crítica:", e);
    } finally {
        if (redis && lockAcquired) {
            await redis.del(LOCK_KEY);
        }
    }
};

export const startAgendaWorker = () => {
    console.log("📅 [AGENDA] Worker Iniciado (Check a cada 1 min).");
    cron.schedule('* * * * *', processReminders);
};
