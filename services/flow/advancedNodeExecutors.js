import axios from 'axios';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@supabase/supabase-js';
import { registerNodeExecutor } from './flowExecutionEngine.js';
import { pickNextSeller } from './salesRoundRobinService.js';
import { whatsappGateway } from '../gateway/whatsappGateway.js';
import { aiStateStore } from '../ai/aiStateStore.js';
import { leadTracker } from '../tracking/leadTracker.js';
import { campaignOptoutService } from '../campaigns/campaignOptoutService.js';
import { handoffAndReport } from '../ai/agentTools.js';
import { callFallbackLLM } from '../ai/llmFallback.js';
import { buildSystemPrompt } from '../../utils/promptBuilder.js';
import { assertSafeExternalUrlWithDns } from '../../utils/urlGuard.js';

const withTimeout = (promise, ms = 18000) => {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timeout (${ms}ms)`)), ms);
            if (typeof timer.unref === 'function') timer.unref();
        })
    ]).finally(() => clearTimeout(timer));
};

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const getCompanyGeminiClient = async (companyId) => {
    const cfg = await aiStateStore.getCompanyAIConfig(companyId);
    const key = (cfg?.aiConfig?.apiKey || process.env.API_KEY || process.env.GEMINI_API_KEY || '').trim();
    if (!key || key.length < 10) return null;
    return { ai: new GoogleGenAI({ apiKey: key }), cfg };
};

// =============================================================================
// 1. NÓ: FILA JUSTA DE VENDAS EM LOOP (sales_round_robin)
// =============================================================================
registerNodeExecutor('sales_round_robin', async ({ node, flow, run, sessionId, renderTemplate }) => {
    const picked = await pickNextSeller({
        companyId: run.company_id,
        poolId: node.data?.pool_id || null,
        inlineMembers: node.data?.inline_members || [],
        nodeId: node.id
    });

    if (!picked?.member) {
        return { nextBranch: 'out', summary: { warning: 'no_seller_available' } };
    }

    const { member, dossierTemplate } = picked;
    const template = node.data?.dossier_template
        || dossierTemplate
        || '🔥 *Novo Lead Qualificado!*\n\n👤 *Nome:* {{lead_name}}\n📱 *WhatsApp:* {{lead_phone}}\n📢 *Campanha:* {{campaign_name}}\n📝 *Resumo:* {{summary}}\n\n👉 Chamar agora: https://wa.me/{{lead_phone}}';

    const dossierText = renderTemplate(template, {
        ...run.context,
        lead_name: run.lead_name,
        lead_phone: run.phone,
        phone: run.phone,
        campaign_name: flow.name,
        seller_name: member.name
    });

    // Atualiza run e atribui owner_id no CRM (se o vendedor estiver vinculado a um perfil)
    await supabase.from('campaign_flow_runs').update({
        assigned_seller_phone: member.phone,
        assigned_seller_name: member.name
    }).eq('id', run.id);

    if (run.lead_id) {
        if (node.data?.assign_crm_owner !== false && member.user_id) {
            await supabase.from('leads')
                .update({ owner_id: member.user_id, updated_at: new Date() })
                .eq('id', run.lead_id)
                .eq('company_id', run.company_id);
        }
        await supabase.from('lead_activities').insert({
            company_id: run.company_id,
            lead_id: run.lead_id,
            type: 'log',
            content: `🤝 Lead distribuído (Round-Robin) para *${member.name}* (${member.phone}) na campanha "${flow.name}".`
        });
    }

    // Dispara dossiê no WhatsApp do vendedor da vez
    if (sessionId && member.phone) {
        await whatsappGateway.sendText({
            sessionId,
            companyId: run.company_id,
            to: member.phone,
            text: dossierText,
            origin: 'system',
            timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, override_typing_time: 1000 }
        });
    }

    return {
        nextBranch: 'out',
        summary: { seller_name: member.name, seller_phone: member.phone }
    };
});

// =============================================================================
// 2. NÓ: CATÁLOGO GOOGLE DRIVE / PASTA DE FOTOS (drive_catalog)
// =============================================================================
registerNodeExecutor('drive_catalog', async ({ node, run, sessionId }) => {
    if (!sessionId) throw new Error('Sessão WhatsApp indisponível para envio de catálogo.');

    const folderId = node.data?.drive_folder_id;
    const mode = node.data?.catalog_mode || 'smart_search';
    const maxItems = Math.min(10, Math.max(1, Number(node.data?.max_items || 5)));

    let query = supabase
        .from('drive_cache')
        .select('id, google_id, name, mime_type, web_view_link, thumbnail_link')
        .eq('company_id', run.company_id)
        .neq('mime_type', 'application/vnd.google-apps.folder');

    if (folderId) {
        query = query.eq('parent_id', folderId);
    }

    const { data: files } = await query.limit(50);
    if (!files || files.length === 0) {
        return { nextBranch: 'out', summary: { files_found: 0 } };
    }

    let selected = files;
    const lastReply = String(run.context?.last_reply || '').toLowerCase();
    if (mode === 'smart_search' && lastReply.length >= 2) {
        const tokens = lastReply.split(/\s+/).filter(t => t.length >= 3);
        const matched = files.filter(f => tokens.some(tok => String(f.name || '').toLowerCase().includes(tok)));
        if (matched.length > 0) selected = matched;
    }
    selected = selected.slice(0, maxItems);

    if (mode === 'send_carousel') {
        const cards = selected.map((f, idx) => ({
            id: f.google_id || `item_${idx}`,
            title: String(f.name || `Item ${idx + 1}`).replace(/\.[^.]+$/, ''),
            body: `Arquivo do catálogo: ${f.name}`,
            imageUrl: f.thumbnail_link || undefined,
            buttons: f.web_view_link
                ? [{ id: `open_${idx}`, type: 'cta_url', text: 'Ver Detalhes', url: f.web_view_link }]
                : [{ id: `interest_${idx}`, type: 'quick_reply', text: 'Tenho Interesse' }]
        }));
        await whatsappGateway.send({
            sessionId,
            companyId: run.company_id,
            to: run.contact_jid,
            type: 'carousel',
            content: `Confira as opções que separei para você:`,
            carousel: { cards },
            fallbackMode: 'auto',
            origin: 'campaign'
        });
    } else {
        for (const f of selected) {
            await whatsappGateway.send({
                sessionId,
                companyId: run.company_id,
                to: run.contact_jid,
                type: f.mime_type?.startsWith('image/') ? 'image' : 'document',
                driveFileId: f.google_id,
                caption: String(f.name || '').replace(/\.[^.]+$/, ''),
                origin: 'campaign',
                timingConfig: { min_delay_seconds: 2, max_delay_seconds: 5, override_typing_time: 1500 }
            });
        }
    }

    return {
        nextBranch: 'out',
        summary: { mode, files_sent: selected.length }
    };
});

// =============================================================================
// 3. NÓ: MÚLTIPLOS LINKS DINÂMICOS (multi_links)
// =============================================================================
registerNodeExecutor('multi_links', async ({ node, run, sessionId }) => {
    if (!sessionId) throw new Error('Sessão WhatsApp indisponível.');
    const links = Array.isArray(node.data?.links) ? node.data.links.filter(l => l?.url && l?.title) : [];
    if (links.length === 0) return { nextBranch: 'out', summary: { links_sent: 0 } };

    const mode = node.data?.links_mode || 'send_all';
    const lastReply = String(run.context?.last_reply || '').toLowerCase();
    let chosen = links;

    if (mode === 'keyword_match' && lastReply) {
        const matched = links.filter(l => {
            const kws = String(l.trigger_keyword || l.title || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
            return kws.some(k => lastReply.includes(k));
        });
        if (matched.length > 0) chosen = matched;
    } else if (mode === 'ai_select' && lastReply) {
        try {
            const client = await getCompanyGeminiClient(run.company_id);
            if (client?.ai) {
                const catalog = links.map((l, i) => `${i}: ${l.title} (${l.description || ''})`).join('\n');
                const res = await client.ai.models.generateContent({
                    model: 'gemini-3.5-flash-lite',
                    contents: `O cliente disse: "${lastReply}". Qual(is) índice(s) abaixo melhor atendem? Responda APENAS números separados por vírgula.\n${catalog}`,
                    config: { temperature: 0.1 }
                });
                const nums = String(res.text || '').match(/\d+/g)?.map(Number).filter(n => n >= 0 && n < links.length) || [];
                if (nums.length > 0) chosen = Array.from(new Set(nums)).map(n => links[n]);
            }
        } catch {}
    }

    if (chosen.length <= 3) {
        await whatsappGateway.send({
            sessionId,
            companyId: run.company_id,
            to: run.contact_jid,
            type: 'interactive_buttons',
            headerTitle: node.data?.label || 'Links Úteis',
            content: 'Separei os links ideais para você acessar agora:',
            buttons: chosen.map((l, i) => ({
                id: l.id || `link_${i}`,
                type: 'cta_url',
                text: l.title.slice(0, 24),
                url: l.url
            })),
            fallbackMode: 'text',
            origin: 'campaign'
        });
    } else {
        const text = chosen.map(l => `🔗 *${l.title}*${l.description ? `\n${l.description}` : ''}\n${l.url}`).join('\n\n');
        await whatsappGateway.sendText({
            sessionId,
            companyId: run.company_id,
            to: run.contact_jid,
            text,
            origin: 'campaign'
        });
    }

    return { nextBranch: 'out', summary: { mode, links_sent: chosen.length } };
});

// =============================================================================
// 4. NÓ: AGENDAMENTO DIRETO COM DISPONIBILIDADE REAL (schedule_meeting)
// =============================================================================
async function findNextAvailableSlots(companyId, rule, maxSlots = 4) {
    const durationMin = Math.max(15, Number(rule?.slot_duration || 30));
    const startHour = rule?.start_hour || '09:00';
    const endHour = rule?.end_hour || '18:00';
    const rawDays = Array.isArray(rule?.days_of_week) && rule.days_of_week.length > 0
        ? rule.days_of_week
        : (Array.isArray(rule?.work_days) && rule.work_days.length > 0 ? rule.work_days : [1, 2, 3, 4, 5]);
    const workDays = rawDays.map(Number);

    const [sH, sM] = startHour.split(':').map(Number);
    const [eH, eM] = endHour.split(':').map(Number);
    const startTotal = (sH || 9) * 60 + (sM || 0);
    const endTotal = (eH || 18) * 60 + (eM || 0);

    const now = new Date();
    const horizon = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const { data: existingAppts } = await supabase
        .from('appointments')
        .select('start_time, end_time')
        .eq('company_id', companyId)
        .neq('status', 'cancelled')
        .gte('start_time', now.toISOString())
        .lte('start_time', horizon.toISOString());

    const busyRanges = (existingAppts || []).map(a => ({
        start: new Date(a.start_time).getTime(),
        end: new Date(a.end_time).getTime()
    }));

    const slots = [];
    for (let dayOffset = 0; dayOffset < 7 && slots.length < maxSlots; dayOffset++) {
        const ref = new Date(now.getTime() + dayOffset * 24 * 60 * 60 * 1000);
        const brtDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(ref);
        const dayStartBrt = new Date(`${brtDateStr}T00:00:00-03:00`);
        const dow = dayStartBrt.getDay();
        if (!workDays.includes(dow)) continue;

        for (let mins = startTotal; mins + durationMin <= endTotal && slots.length < maxSlots; mins += durationMin) {
            const hh = String(Math.floor(mins / 60)).padStart(2, '0');
            const mm = String(mins % 60).padStart(2, '0');
            const slotStart = new Date(`${brtDateStr}T${hh}:${mm}:00-03:00`);
            const slotEnd = new Date(slotStart.getTime() + durationMin * 60 * 1000);

            if (slotStart.getTime() <= now.getTime() + 30 * 60 * 1000) continue; // mínimo 30 min de antecedência
            const overlaps = busyRanges.some(b => slotStart.getTime() < b.end && slotEnd.getTime() > b.start);
            if (!overlaps) {
                slots.push({
                    startIso: slotStart.toISOString(),
                    endIso: slotEnd.toISOString(),
                    label: `${slotStart.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'short', day: '2-digit', month: '2-digit' })} às ${hh}:${mm}`
                });
            }
        }
    }
    return slots;
}

registerNodeExecutor('schedule_meeting', async ({ node, run, sessionId }) => {
    if (!sessionId) throw new Error('Sessão WhatsApp indisponível.');

    let rule = null;
    if (node.data?.availability_rule_slug) {
        const { data } = await supabase
            .from('availability_rules')
            .select('*')
            .eq('company_id', run.company_id)
            .eq('slug', node.data.availability_rule_slug)
            .maybeSingle();
        rule = data;
    }
    if (!rule) {
        const { data } = await supabase
            .from('availability_rules')
            .select('*')
            .eq('company_id', run.company_id)
            .eq('is_active', true)
            .limit(1)
            .maybeSingle();
        rule = data;
    }

    const baseUrl = (process.env.FRONTEND_URL || 'https://wancora-crm.netlify.app').replace(/\/$/, '');
    const bookingUrl = rule?.slug ? `${baseUrl}/agendar/${rule.slug}` : null;
    const mode = node.data?.meeting_mode || 'direct_book';

    // MODO DIRETO (consulta disponibilidades reais do sistema de agenda)
    if (mode === 'direct_book' || mode === 'ai_book') {
        const slots = await findNextAvailableSlots(run.company_id, rule, 4);
        if (slots.length === 0) {
            const fallbackMsg = bookingUrl
                ? `📅 Nossa agenda dos próximos dias está cheia no momento, mas você pode acompanhar novos horários aqui:\n${bookingUrl}`
                : '📅 Nossa agenda dos próximos dias está lotada no momento. Em breve entraremos em contato com novos horários!';
            await whatsappGateway.sendText({
                sessionId,
                companyId: run.company_id,
                to: run.contact_jid,
                text: fallbackMsg,
                origin: 'campaign'
            });
            return { nextBranch: 'not_booked', summary: { reason: 'no_slots', booking_url: bookingUrl } };
        }

        // Se auto_confirm_slot estiver ativo, cria o agendamento diretamente no próximo horário livre real
        if (node.data?.auto_confirm_slot === true) {
            const chosen = slots[0];
            const { data: appt, error: apptErr } = await supabase
                .from('appointments')
                .insert({
                    company_id: run.company_id,
                    user_id: rule?.user_id || null,
                    lead_id: run.lead_id || null,
                    title: node.data?.meeting_title || `Reunião — ${run.lead_name || 'Cliente'}`,
                    description: 'Agendamento direto automático via Fluxo Wancora.',
                    start_time: chosen.startIso,
                    end_time: chosen.endIso,
                    status: 'confirmed',
                    is_task: false,
                    origin: 'flow_direct'
                })
                .select('id')
                .single();

            if (!apptErr && appt) {
                await whatsappGateway.sendText({
                    sessionId,
                    companyId: run.company_id,
                    to: run.contact_jid,
                    text: `✅ Reunião confirmada para *${chosen.label}*!\nSe precisar ajustar o horário, basta me avisar por aqui.`,
                    origin: 'campaign'
                });
                return { nextBranch: 'booked', summary: { appointment_id: appt.id, slot: chosen.label } };
            }
        }

        // Oferece os horários reais disponíveis encontrados na agenda
        const slotsList = slots.map((s, i) => `${i + 1}. ${s.label}`).join('\n');
        const msg = `📅 Encontrei os seguintes horários livres na nossa agenda:\n\n${slotsList}\n\nQual dessas opções fica melhor para você?${bookingUrl ? `\n\nSe preferir ver outros dias: ${bookingUrl}` : ''}`;
        await whatsappGateway.sendText({
            sessionId,
            companyId: run.company_id,
            to: run.contact_jid,
            text: msg,
            origin: 'campaign'
        });
        return { nextBranch: 'link_sent', summary: { offered_slots: slots.map(s => s.label), booking_url: bookingUrl } };
    }

    // MODO LINK ONLINE
    if (bookingUrl) {
        await whatsappGateway.send({
            sessionId,
            companyId: run.company_id,
            to: run.contact_jid,
            type: 'interactive_buttons',
            headerTitle: 'Agendamento Online',
            content: 'Escolha o melhor dia e horário para conversarmos clicando no botão abaixo:',
            buttons: [{ id: 'book_now', type: 'cta_url', text: 'Escolher Horário', url: bookingUrl }],
            fallbackMode: 'text',
            origin: 'campaign'
        });
        return { nextBranch: 'link_sent', summary: { booking_url: bookingUrl } };
    }

    return { nextBranch: 'not_booked', summary: { reason: 'no_rule_configured' } };
});

// =============================================================================
// 5. NÓ: AGENTE IA COM OBJETIVO, SCRIPT CONDICIONAL E SAÍDAS ESTRUTURADAS (ai_agent)
// =============================================================================
registerNodeExecutor('ai_agent', async ({ node, flow, run, sessionId, enqueueFlowStep, setWaitingPointer }) => {
    if (!sessionId) throw new Error('Sessão WhatsApp indisponível para o nó Agente IA.');
    if (flow.ai_active === false || flow.status === 'stopped') {
        return { stop: true, summary: { stopped_reason: 'flow_ai_stopped' } };
    }

    const clientBundle = await getCompanyGeminiClient(run.company_id);
    if (!clientBundle?.ai) throw new Error('API Key Gemini não configurada para esta empresa.');

    const { ai, cfg } = clientBundle;
    const allAgents = cfg?.agents || [];
    const agent = (node.data?.agent_id ? allAgents.find(a => a.id === node.data.agent_id) : allAgents[0]) || {
        name: 'Assistente',
        personality_config: { role: 'Consultor', tone: 'profissional e empático' },
        flow_config: {}
    };

    const maxTurns = Math.max(1, Math.min(20, Number(node.data?.max_turns || 6)));
    const currentTurns = Number(run.context?.ai_node_turns?.[node.id] || 0);
    const userMessage = run.context?.last_reply || `Inicie o atendimento da campanha "${flow.name}" com ${run.lead_name || 'o cliente'}.`;
    const flowMaterials = Array.isArray(flow.ai_materials) ? flow.ai_materials : [];
    const flowOptoutCfg = flow.optout_config || {};

    const mergedAgent = {
        ...agent,
        flow_config: {
            ...(agent.flow_config || {}),
            objective: node.data?.objective || agent.flow_config?.objective,
            conditional_script: node.data?.conditional_script || agent.flow_config?.conditional_script,
            enable_reactions: node.data?.enable_reactions !== undefined ? node.data.enable_reactions : agent.flow_config?.enable_reactions
        }
    };

    let systemInstruction = buildSystemPrompt(mergedAgent);
    systemInstruction += `\n\n[CONTROLE DE FLUXO DA CAMPANHA "${flow.name}"]
Você está executando uma etapa de um fluxo automatizado.
PROTOCOLO ZERO INSISTÊNCIA ANTI-BAN: Se o lead demonstrar desinteresse ou recusar a abordagem, despeça-se educadamente em 1 frase curta SEM insistir e finalize com [FLOW_OUT:rejected].
Quando uma destas condições acontecer, adicione EXATAMENTE uma destas tags no final da resposta (ela será removida antes de enviar ao cliente):
- [FLOW_OUT:goal_met] -> Quando o objetivo desta etapa for cumprido com sucesso (lead aceitou, qualificou ou confirmou).
- [FLOW_OUT:rejected] -> Quando o lead recusar claramente ou não tiver perfil/interesse.
- [FLOW_OUT:human] -> Quando o lead pedir atendimento humano ou o caso exigir intervenção manual.
Se ainda precisa continuar conversando para atingir o objetivo, NÃO coloque nenhuma tag [FLOW_OUT:...].`;

    if (flowMaterials.length > 0) {
        const matList = flowMaterials
            .map((m, idx) => `- ID="${m.id || idx + 1}" | Título="${m.title || 'Material'}" | Quando enviar: ${m.trigger_hint || 'quando o lead solicitar'}`)
            .join('\n');
        systemInstruction += `\n\n[MATERIAIS SOB DEMANDA DO FLUXO]
Se o lead solicitar algum dos materiais abaixo, inclua a tag [SEND_MATERIAL:<ID>] no final da resposta (ela será removida e o arquivo/link será enviado automaticamente no WhatsApp):
${matList}`;
    }

    const recentTurns = await aiStateStore.getRecentTurns(run.company_id, run.contact_jid);
    const contents = [
        ...recentTurns.map(t => ({ role: t.role === 'model' ? 'model' : 'user', parts: [{ text: t.text }] })),
        { role: 'user', parts: [{ text: userMessage }] }
    ];

    const modelName = agent.model && !/preview|1\.5|2\.0|2\.5/i.test(agent.model) ? agent.model : 'gemini-3.5-flash-lite';
    let reply = '';
    try {
        const res = await withTimeout(ai.models.generateContent({
            model: modelName,
            contents,
            config: { systemInstruction, temperature: 0.45 }
        }), 20000);
        reply = String(res?.text || '').trim();
    } catch (genErr) {
        const msg = String(genErr?.message || '');
        if (/429|503|500|RESOURCE_EXHAUSTED|overloaded|Timeout/i.test(msg)) {
            await new Promise(r => setTimeout(r, 2000));
            try {
                const resLite = await withTimeout(ai.models.generateContent({
                    model: 'gemini-3.5-flash-lite',
                    contents,
                    config: { systemInstruction, temperature: 0.45 }
                }), 20000);
                reply = String(resLite?.text || '').trim();
            } catch {
                const l3 = await callFallbackLLM({ systemInstruction, contents, temperature: 0.45 });
                if (l3?.text) {
                    reply = String(l3.text).trim();
                } else {
                    throw genErr;
                }
            }
        } else {
            throw genErr;
        }
    }
    let branch = null;

    // Extrai eventuais pedidos de envio de material [SEND_MATERIAL:<ID>]
    const requestedMaterialIds = [];
    reply = reply.replace(/\[SEND_MATERIAL:([^\]]+)\]/gi, (_, matId) => {
        if (matId) requestedMaterialIds.push(String(matId).trim());
        return '';
    }).trim();

    const outMatch = reply.match(/\[FLOW_OUT:(goal_met|rejected|human)\]/i);
    if (outMatch) {
        branch = outMatch[1].toLowerCase();
        reply = reply.replace(/\[FLOW_OUT:(goal_met|rejected|human)\]/gi, '').trim();
    }
    reply = reply.replace(/\[END_SESSION\]/gi, '').trim();

    if (mergedAgent.flow_config?.enable_reactions === false) {
        reply = reply.replace(/\[REACT:\s*.+?\]/gi, '').trim();
    }

    if (reply) {
        const chunks = reply.split(/\[SPLIT\]/i).map(c => c.trim()).filter(Boolean);
        for (const chunk of chunks) {
            await whatsappGateway.sendText({
                sessionId,
                companyId: run.company_id,
                to: run.contact_jid,
                text: chunk,
                origin: 'ai',
                timingConfig: { min_delay_seconds: 2, max_delay_seconds: 5, override_typing_time: 2500 }
            });
        }
        await aiStateStore.appendSessionTurn(run.company_id, run.contact_jid, 'user', userMessage);
        await aiStateStore.appendSessionTurn(run.company_id, run.contact_jid, 'model', chunks.join('\n'));
    }

    // Envia materiais sob demanda solicitados pela IA
    for (const matId of requestedMaterialIds) {
        const mat = flowMaterials.find(m => String(m.id) === matId || String(m.title || '').toLowerCase() === matId.toLowerCase());
        if (mat) {
            await campaignOptoutService.sendCampaignMaterialItem({
                sessionId,
                companyId: run.company_id,
                to: run.contact_jid,
                material: mat,
                origin: 'ai'
            }).catch(() => {});
        }
    }

    // Registra lead no LeadTracker + autoriza IA (TTL 365d)
    const cleanPhone = String(run.phone || run.contact_jid || '').split('@')[0].replace(/\D/g, '');
    if (cleanPhone && branch !== 'rejected') {
        leadTracker.upsertLeadContext(run.company_id, {
            lead_id: run.lead_id || null,
            lead_name: run.lead_name || null,
            phone: cleanPhone,
            jid: run.contact_jid,
            session_id: sessionId,
            campaign_id: flow.id,
            campaign_name: flow.name || 'Fluxo Visual',
            agent_id: agent.id || null,
            ai_authorized: true,
            source: 'flow'
        });
        await aiStateStore.authorizeLead(run.company_id, cleanPhone, {
            source: 'flow',
            campaignId: flow.id,
            campaignName: flow.name || 'Fluxo Visual',
            agentId: agent.id || null,
            ttlSeconds: 365 * 86400
        }).catch(() => {});
    }

    // Se o lead recusou (branch === 'rejected'), registra imediatamente na Lista de Cancelados + envia despedida configurada
    if (branch === 'rejected' && cleanPhone) {
        await campaignOptoutService.markLeadOptedOut({
            companyId: run.company_id,
            flowId: flow.id,
            leadId: run.lead_id || null,
            phone: cleanPhone,
            leadName: run.lead_name || null,
            reason: 'flow_ai_rejected',
            lastMessage: userMessage,
            optoutConfig: flowOptoutCfg,
            sessionId,
            remoteJid: run.contact_jid
        }).catch(() => {});
    }

    const nextTurns = currentTurns + 1;
    const updatedCtx = {
        ...(run.context || {}),
        summary: reply.slice(0, 300),
        ai_node_turns: { ...(run.context?.ai_node_turns || {}), [node.id]: nextTurns }
    };

    if (branch === 'human') {
        await aiStateStore.pauseAI(run.company_id, run.contact_jid, 'flow_ai_handoff');
    }

    if (branch) {
        await supabase.from('campaign_flow_runs').update({ context: updatedCtx }).eq('id', run.id);
        return { nextBranch: branch, summary: { agent: agent.name, turns: nextTurns, branch } };
    }

    if (nextTurns >= maxTurns) {
        await supabase.from('campaign_flow_runs').update({ context: updatedCtx }).eq('id', run.id);
        return { nextBranch: 'timeout', summary: { agent: agent.name, turns: nextTurns, reason: 'max_turns' } };
    }

    // Continua aguardando próxima resposta do lead dentro deste nó `ai_agent`
    const timeoutHours = Math.max(0.25, Number(node.data?.timeout_hours || 24));
    const timeoutMs = Math.floor(timeoutHours * 3600 * 1000);
    const contactKey = aiStateStore.normalizeContactKey(run.contact_jid);

    await supabase.from('campaign_flow_runs').update({
        context: updatedCtx,
        status: 'waiting_reply',
        resume_at: new Date(Date.now() + timeoutMs)
    }).eq('id', run.id);

    await setWaitingPointer(run.company_id, contactKey, {
        runId: run.id,
        flowId: flow.id,
        nodeId: node.id,
        nodeType: 'ai_agent',
        stepCount: (run.step_count || 1)
    }, Math.ceil(timeoutMs / 1000) + 300);

    await enqueueFlowStep({
        runId: run.id,
        flowId: flow.id,
        companyId: run.company_id,
        nodeId: node.id,
        stepCount: (run.step_count || 1) + 1,
        delayMs: timeoutMs,
        isTimeout: true
    });

    return { waiting: true, summary: { agent: agent.name, turns: nextTurns, waiting_reply: true } };
});

// =============================================================================
// 6. NÓ: TRANSFERÊNCIA PARA HUMANO (human_handoff)
// =============================================================================
registerNodeExecutor('human_handoff', async ({ node, flow, run, clearWaitingPointer }) => {
    const contactKey = aiStateStore.normalizeContactKey(run.contact_jid);
    await clearWaitingPointer(run.company_id, contactKey);
    await aiStateStore.pauseAI(run.company_id, contactKey, 'flow_human_handoff');

    const notifyPhones = Array.isArray(node.data?.notify_phones) ? node.data.notify_phones : [];
    const reason = node.data?.handoff_reason || `Transferido pelo fluxo "${flow.name}"`;
    const summary = run.context?.summary || run.context?.last_reply || 'Atendimento transferido para humano.';

    await handoffAndReport(run.company_id, run.lead_id, run.contact_jid, summary, reason, notifyPhones).catch(() => {});

    await supabase.from('campaign_flow_runs').update({
        status: 'completed',
        completed_at: new Date()
    }).eq('id', run.id);

    return { stop: true, summary: { reason, notified: notifyPhones.length } };
});

// =============================================================================
// 7. NÓ: WEBHOOK HTTP EXTERNO ANTI-SSRF (webhook_http)
// =============================================================================
registerNodeExecutor('webhook_http', async ({ node, flow, run }) => {
    const targetUrl = String(node.data?.webhook_url || '').trim();
    if (!targetUrl) return { nextBranch: 'error', summary: { error: 'missing_url' } };

    try {
        await assertSafeExternalUrlWithDns(targetUrl);
        const method = node.data?.webhook_method === 'GET' ? 'GET' : 'POST';
        const headers = typeof node.data?.webhook_headers === 'object' && node.data.webhook_headers
            ? node.data.webhook_headers
            : {};

        const response = await axios({
            url: targetUrl,
            method,
            headers: { 'Content-Type': 'application/json', ...headers },
            timeout: 10000,
            maxRedirects: 0,
            maxContentLength: 1024 * 1024,
            ...(method === 'POST' ? {
                data: {
                    flow_id: flow.id,
                    flow_name: flow.name,
                    run_id: run.id,
                    lead_id: run.lead_id,
                    lead_name: run.lead_name,
                    phone: run.phone,
                    context: run.context || {}
                }
            } : {})
        });

        return { nextBranch: 'ok', summary: { status: response.status } };
    } catch (err) {
        return { nextBranch: 'error', summary: { error: err.message } };
    }
});

console.log('🧩 [FLOW ENGINE] 7 executores avançados registrados (ai_agent, drive_catalog, multi_links, schedule_meeting, sales_round_robin, human_handoff, webhook_http).');
