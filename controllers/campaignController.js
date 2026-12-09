import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI } from "@google/genai";
import { resolveSpintax } from "../utils/spintax.js";
import { computeNextRunAt } from "../utils/recurrenceHelper.js";
import { campaignQueue } from "../workers/campaignQueue.js";
import { sendMessage } from "../services/baileys/sender.js";
import { getSessionId } from "./whatsappController.js";
import { aiStateStore } from "../services/ai/aiStateStore.js";
import { leadTracker } from "../services/tracking/leadTracker.js";
import { campaignOptoutService } from "../services/campaigns/campaignOptoutService.js";
import { reanalyzeCampaignConversations } from "../services/campaigns/campaignReanalyzeService.js";
import { formatTinyInstruction } from "../utils/tinyFont.js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

export { resolveSpintax };

const normalizePhone = (raw) => {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length < 10) return null;
    if (digits.length === 10 || digits.length === 11) return `55${digits}`;
    return digits;
};

const getGreetingByTime = (timezone = 'America/Sao_Paulo') => {
    try {
        const hourStr = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone,
            hour: '2-digit',
            hour12: false
        }).format(new Date());
        const hour = Number(hourStr);
        if (hour >= 5 && hour < 12) return 'Bom dia';
        if (hour >= 12 && hour < 18) return 'Boa tarde';
        return 'Boa noite';
    } catch {
        return 'Olá';
    }
};

export const renderCampaignMessage = (template, recipient, timezone = 'America/Sao_Paulo') => {
    if (!template) return '';
    let text = resolveSpintax(String(template));
    const fullName = String(recipient?.name || 'Cliente').trim() || 'Cliente';
    const firstName = fullName.split(/\s+/)[0] || 'Cliente';
    const phone = String(recipient?.phone || '');
    const vars = recipient?.variables && typeof recipient.variables === 'object' ? recipient.variables : {};
    const saudacao = getGreetingByTime(timezone);

    const map = {
        nome: fullName,
        name: fullName,
        primeiro_nome: firstName,
        first_name: firstName,
        telefone: phone,
        phone,
        saudacao,
        saudacao_lower: saudacao.toLowerCase(),
        greeting: saudacao,
        ...Object.fromEntries(
            Object.entries(vars).map(([k, v]) => [String(k).trim().toLowerCase(), String(v ?? '')])
        )
    };

    text = text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, rawKey) => {
        const key = String(rawKey).trim().toLowerCase();
        return map[key] !== undefined ? map[key] : '';
    });

    return text.trim();
};

const resolveCompanyGemini = async (companyId) => {
    const cfg = await aiStateStore.getCompanyAIConfig(companyId);
    const apiKey = (cfg?.aiConfig?.apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
    if (!apiKey) throw new Error("API Key do Gemini não configurada para esta empresa.");
    const rawModel = cfg?.aiConfig?.model;
    const isValid = rawModel && !/preview|gemini-1\.5|gemini-2\.0|gemini-2\.5/i.test(rawModel);
    const model = isValid ? rawModel : 'gemini-3.5-flash-lite';
    return { ai: new GoogleGenAI({ apiKey }), model };
};

export const createCampaign = async (req, res) => {
    const companyId = req.user.companyId;
    const {
        name,
        selectedTags = [],
        stageIds = [],
        leadIds = [],
        customContacts = [],
        saveCustomContactsToCrm = false,
        message,
        media = null,
        abTest = null,
        aiPersonalization = null,
        scheduleWindow = null,
        antiBan = null,
        sessionId: requestedSessionId = null,
        scheduledAt = null,
        enableAiFollowup = false,
        followupAgentId = null,
        aiWindowDays = 7,
        cadenceConfig = null,
        recurrenceConfig = null,
        sequenceBlocks = [],
        aiMaterials = [],
        optoutConfig = null
    } = req.body || {};

    if (!companyId || !String(name || '').trim()) {
        return res.status(400).json({ error: "Nome da campanha é obrigatório." });
    }
    const hasSeqBlocks = Array.isArray(sequenceBlocks) && sequenceBlocks.some(b => b && (String(b.text || b.content || '').trim() || b.url));
    if (!String(message || '').trim() && !media?.url && !hasSeqBlocks) {
        return res.status(400).json({ error: "Informe uma mensagem, anexe uma mídia ou adicione blocos na sequência." });
    }

    const hasTags = Array.isArray(selectedTags) && selectedTags.length > 0;
    const hasStages = Array.isArray(stageIds) && stageIds.length > 0;
    const hasLeadIds = Array.isArray(leadIds) && leadIds.length > 0;
    const hasCustom = Array.isArray(customContacts) && customContacts.length > 0;

    if (!hasTags && !hasStages && !hasLeadIds && !hasCustom) {
        return res.status(400).json({
            error: "Selecione ao menos uma fonte de público (Tags, Etapas do CRM, Leads ou Planilha/Lista)."
        });
    }

    const safeAiFollowup = Boolean(enableAiFollowup);
    const safeWindowDays = Math.max(1, Math.min(Number(aiWindowDays) || 7, 90));
    const safeAgentId = safeAiFollowup && followupAgentId ? String(followupAgentId) : null;

    try {
        console.log(`🚀 [CAMPAIGN] Criando disparo rápido: "${name}" (Empresa: ${companyId})`);

        if (safeAgentId) {
            const { data: agentRow } = await supabase
                .from('agents')
                .select('id')
                .eq('id', safeAgentId)
                .eq('company_id', companyId)
                .maybeSingle();
            if (!agentRow) {
                return res.status(400).json({ error: "Agente de follow-up inválido ou não pertence à empresa." });
            }
        }

        // 1. Coleta e deduplica destinatários de todas as fontes escolhidas
        const recipientMap = new Map(); // phone -> { leadId, name, phone, variables }

        const addRecipient = (item) => {
            const phone = normalizePhone(item.phone);
            if (!phone) return;
            const existing = recipientMap.get(phone);
            if (existing) {
                recipientMap.set(phone, {
                    leadId: existing.leadId || item.leadId || null,
                    name: existing.name !== 'Cliente' ? existing.name : (item.name || 'Cliente'),
                    phone,
                    variables: { ...(existing.variables || {}), ...(item.variables || {}) }
                });
            } else {
                recipientMap.set(phone, {
                    leadId: item.leadId || null,
                    name: String(item.name || 'Cliente').trim() || 'Cliente',
                    phone,
                    variables: item.variables && typeof item.variables === 'object' ? item.variables : {}
                });
            }
        };

        if (hasTags) {
            const { data: tagLeads, error } = await supabase
                .from('leads')
                .select('id, name, phone')
                .eq('company_id', companyId)
                .overlaps('tags', selectedTags)
                .neq('status', 'archived');
            if (error) throw error;
            (tagLeads || []).forEach(l => addRecipient({ leadId: l.id, name: l.name, phone: l.phone }));
        }

        if (hasStages) {
            const { data: stageLeads, error } = await supabase
                .from('leads')
                .select('id, name, phone')
                .eq('company_id', companyId)
                .in('pipeline_stage_id', stageIds)
                .neq('status', 'archived');
            if (error) throw error;
            (stageLeads || []).forEach(l => addRecipient({ leadId: l.id, name: l.name, phone: l.phone }));
        }

        if (hasLeadIds) {
            const { data: pickedLeads, error } = await supabase
                .from('leads')
                .select('id, name, phone')
                .eq('company_id', companyId)
                .in('id', leadIds.slice(0, 2000));
            if (error) throw error;
            (pickedLeads || []).forEach(l => addRecipient({ leadId: l.id, name: l.name, phone: l.phone }));
        }

        if (hasCustom) {
            const limited = customContacts.slice(0, 5000);
            for (const c of limited) {
                addRecipient({
                    leadId: null,
                    name: c?.name || 'Cliente',
                    phone: c?.phone,
                    variables: c?.variables || {}
                });
            }

            // Opcional: salvar contatos importados no CRM (sem duplicar telefone e no funil padrão configurado)
            if (saveCustomContactsToCrm) {
                const phones = Array.from(recipientMap.keys());
                const allLookupPhones = new Set();
                for (const p of phones) {
                    allLookupPhones.add(p);
                    if (p.startsWith('55') && p.length === 13 && p[4] === '9') {
                        allLookupPhones.add(p.slice(0, 4) + p.slice(5));
                    } else if (p.startsWith('55') && p.length === 12) {
                        allLookupPhones.add(p.slice(0, 4) + '9' + p.slice(4));
                    }
                }

                // Consulta deduplicação em chunks de 500 (suporta até 5.000 contatos sem perder índices > 1000)
                const lookupList = Array.from(allLookupPhones);
                const existingMap = new Map();
                for (let i = 0; i < lookupList.length; i += 500) {
                    const { data: existingRows } = await supabase
                        .from('leads')
                        .select('id, phone')
                        .eq('company_id', companyId)
                        .in('phone', lookupList.slice(i, i + 500));
                    (existingRows || []).forEach(r => {
                        const np = normalizePhone(r.phone);
                        if (np) {
                            existingMap.set(np, r.id);
                            if (np.startsWith('55') && np.length === 13 && np[4] === '9') {
                                existingMap.set(np.slice(0, 4) + np.slice(5), r.id);
                            } else if (np.startsWith('55') && np.length === 12) {
                                existingMap.set(np.slice(0, 4) + '9' + np.slice(4), r.id);
                            }
                        }
                    });
                }

                // Resolve a 1ª etapa do funil padrão configurado (pipelines.is_default = true)
                let defaultStageId = null;
                const { data: defaultPipe } = await supabase
                    .from('pipelines')
                    .select('id')
                    .eq('company_id', companyId)
                    .eq('is_default', true)
                    .order('created_at', { ascending: true })
                    .limit(1)
                    .maybeSingle();

                const targetPipeId = defaultPipe?.id || (await supabase
                    .from('pipelines')
                    .select('id')
                    .eq('company_id', companyId)
                    .order('created_at', { ascending: true })
                    .limit(1)
                    .maybeSingle()).data?.id || null;

                if (targetPipeId) {
                    const { data: firstStage } = await supabase
                        .from('pipeline_stages')
                        .select('id')
                        .eq('company_id', companyId)
                        .eq('pipeline_id', targetPipeId)
                        .order('position', { ascending: true })
                        .limit(1)
                        .maybeSingle();
                    defaultStageId = firstStage?.id || null;
                }
                if (!defaultStageId) {
                    const { data: anyStage } = await supabase
                        .from('pipeline_stages')
                        .select('id')
                        .eq('company_id', companyId)
                        .order('position', { ascending: true })
                        .limit(1)
                        .maybeSingle();
                    defaultStageId = anyStage?.id || null;
                }

                const basePos = Date.now();
                const toInsert = [];
                let idxPos = 0;
                for (const [phone, rec] of recipientMap.entries()) {
                    if (existingMap.has(phone)) {
                        rec.leadId = existingMap.get(phone);
                    } else if (!rec.leadId) {
                        const vars = rec.variables || {};
                        toInsert.push({
                            company_id: companyId,
                            name: rec.name,
                            phone,
                            email: vars.email || null,
                            pipeline_stage_id: defaultStageId,
                            position: basePos + idxPos++,
                            tags: ['importado_campanha'],
                            status: 'new'
                        });
                    }
                }
                if (toInsert.length > 0) {
                    for (let i = 0; i < toInsert.length; i += 100) {
                        const { data: inserted, error: insErr } = await supabase
                            .from('leads')
                            .insert(toInsert.slice(i, i + 100))
                            .select('id, phone');
                        if (insErr) {
                            console.warn(`⚠️ [CAMPAIGN] Erro ao salvar lote de leads no CRM: ${insErr.message}`);
                        }
                        (inserted || []).forEach(row => {
                            const p = normalizePhone(row.phone);
                            if (p && recipientMap.has(p)) recipientMap.get(p).leadId = row.id;
                        });
                    }
                }
            }
        }

        const recipients = Array.from(recipientMap.values());
        if (recipients.length === 0) {
            return res.status(404).json({ error: "Nenhum destinatário válido encontrado nas fontes selecionadas." });
        }

        // 2. Normaliza configurações de Anti-Ban, Janela, A/B e IA
        const minDelay = Math.max(10, Math.min(Number(antiBan?.minDelaySeconds) || 20, 300));
        const maxDelay = Math.max(minDelay + 5, Math.min(Number(antiBan?.maxDelaySeconds) || 55, 600));
        const batchSize = Math.max(0, Math.min(Number(antiBan?.batchSize) || 15, 200));
        const batchPauseMinutes = Math.max(0, Math.min(Number(antiBan?.batchPauseMinutes) || 5, 60));
        const dailyLimit = Math.max(10, Math.min(Number(antiBan?.dailyLimit) || 250, 5000));

        const normalizedConfig = {
            sessionId: requestedSessionId || null,
            media: media?.url ? {
                type: media.type || 'image',
                url: String(media.url),
                caption: media.caption || '',
                fileName: media.fileName || '',
                mimetype: media.mimetype || '',
                instruction: String(media.instruction || '').replace(/\r?\n/g, ' ').trim().slice(0, 55),
                simulateRecordingSeconds: Number(media.simulateRecordingSeconds) || 6
            } : null,
            abTest: abTest?.enabled && (String(abTest.messageB || '').trim() || abTest.mediaB?.url) ? {
                enabled: true,
                splitPercentA: Math.max(10, Math.min(Number(abTest.splitPercentA) || 50, 90)),
                messageB: String(abTest.messageB || ''),
                mediaB: abTest.mediaB?.url ? abTest.mediaB : null
            } : { enabled: false, splitPercentA: 100, messageB: '', mediaB: null },
            aiPersonalization: {
                enabled: Boolean(aiPersonalization?.enabled),
                tone: String(aiPersonalization?.tone || 'natural'),
                instructions: String(aiPersonalization?.instructions || '').slice(0, 600)
            },
            scheduleWindow: {
                enabled: Boolean(scheduleWindow?.enabled),
                daysOfWeek: Array.isArray(scheduleWindow?.daysOfWeek) && scheduleWindow.daysOfWeek.length > 0
                    ? scheduleWindow.daysOfWeek.map(Number)
                    : [1, 2, 3, 4, 5],
                startHour: scheduleWindow?.startHour || '08:00',
                endHour: scheduleWindow?.endHour || '19:00',
                timezone: scheduleWindow?.timezone || 'America/Sao_Paulo'
            },
            antiBan: {
                preset: antiBan?.preset || 'balanced',
                min_delay: minDelay,
                max_delay: maxDelay,
                batch_size: batchSize,
                batch_pause_minutes: batchPauseMinutes,
                daily_limit: dailyLimit,
                simulate_typing: antiBan?.simulateTyping !== false
            },
            audienceSummary: {
                tags: selectedTags,
                stageIds,
                leadIdsCount: hasLeadIds ? leadIds.length : 0,
                customContactsCount: hasCustom ? customContacts.length : 0,
                totalUnique: recipients.length
            }
        };

        const scheduledDate = scheduledAt ? new Date(scheduledAt) : new Date();
        const baseDelayMs = !Number.isNaN(scheduledDate.getTime())
            ? Math.max(0, scheduledDate.getTime() - Date.now())
            : 0;

        // Normaliza Cadência Multi-Dias (Dia 0, Dia 2, Dia 4, Dia 6, Dia 7...)
        const normalizedCadence = cadenceConfig?.enabled && Array.isArray(cadenceConfig.steps) && cadenceConfig.steps.length > 0
            ? {
                enabled: true,
                nudge_policy: cadenceConfig.nudge_policy === 'single' ? 'single' : 'disable',
                steps: cadenceConfig.steps
                    .filter(s => s && (String(s.message || '').trim().length > 0 || (Array.isArray(s.blocks) && s.blocks.length > 0)))
                    .map((s, idx) => ({
                        day_offset: Math.max(1, Number(s.day_offset) || ((idx + 1) * 2)),
                        label: String(s.label || `Dia ${Number(s.day_offset) || ((idx + 1) * 2)}`).slice(0, 80),
                        message: String(s.message || '').trim(),
                        blocks: Array.isArray(s.blocks) ? s.blocks.slice(0, 10) : []
                    }))
                    .sort((a, b) => a.day_offset - b.day_offset)
            }
            : { enabled: false, nudge_policy: 'disable', steps: [] };

        const normalizedSequenceBlocks = Array.isArray(sequenceBlocks)
            ? sequenceBlocks
                .filter(b => b && (String(b.text || b.caption || b.content || '').trim() || b.url))
                .slice(0, 12)
                .map((b, idx) => ({
                    id: String(b.id || `seq_${idx + 1}`),
                    type: String(b.type || 'text'),
                    text: String(b.text || b.caption || b.content || ''),
                    url: b.url ? String(b.url) : '',
                    fileName: b.fileName ? String(b.fileName) : '',
                    mimetype: b.mimetype ? String(b.mimetype) : '',
                    instruction: String(b.instruction || '').replace(/\r?\n/g, ' ').trim().slice(0, 55),
                    simulateRecordingSeconds: Number(b.simulateRecordingSeconds) || 5
                }))
            : [];

        const normalizedAiMaterials = Array.isArray(aiMaterials)
            ? aiMaterials
                .filter(m => m && (m.url || String(m.text || m.caption || '').trim()))
                .slice(0, 20)
                .map((m, idx) => ({
                    id: String(m.id || `mat_${idx + 1}`),
                    title: String(m.title || `Material ${idx + 1}`).trim().slice(0, 100),
                    trigger_hint: String(m.trigger_hint || '').trim().slice(0, 250),
                    type: String(m.type || (m.url ? 'document' : 'text')),
                    url: m.url ? String(m.url) : '',
                    fileName: m.fileName ? String(m.fileName) : '',
                    mimetype: m.mimetype ? String(m.mimetype) : '',
                    instruction: String(m.instruction || '').replace(/\r?\n/g, ' ').trim().slice(0, 55),
                    caption: String(m.caption || m.text || '').trim().slice(0, 800)
                }))
            : [];

        const normalizedOptoutConfig = {
            enabled: optoutConfig?.enabled !== false,
            allow_other_campaigns: Boolean(optoutConfig?.allow_other_campaigns),
            farewell_instruction: String(optoutConfig?.farewell_instruction || '').trim().slice(0, 500),
            send_farewell_material: Boolean(optoutConfig?.send_farewell_material),
            farewell_material: optoutConfig?.farewell_material && (optoutConfig.farewell_material.url || optoutConfig.farewell_material.text || optoutConfig.farewell_material.caption)
                ? {
                    type: String(optoutConfig.farewell_material.type || (optoutConfig.farewell_material.url ? 'link' : 'text')),
                    title: String(optoutConfig.farewell_material.title || 'Material').slice(0, 100),
                    url: optoutConfig.farewell_material.url ? String(optoutConfig.farewell_material.url) : '',
                    fileName: optoutConfig.farewell_material.fileName ? String(optoutConfig.farewell_material.fileName) : '',
                    mimetype: optoutConfig.farewell_material.mimetype ? String(optoutConfig.farewell_material.mimetype) : '',
                    instruction: String(optoutConfig.farewell_material.instruction || '').replace(/\r?\n/g, ' ').trim().slice(0, 55),
                    caption: String(optoutConfig.farewell_material.caption || optoutConfig.farewell_material.text || '').trim().slice(0, 600),
                    text: String(optoutConfig.farewell_material.text || optoutConfig.farewell_material.caption || '').trim().slice(0, 600)
                }
                : null
        };

        // Normaliza Recorrência Programada (mensal, semanal, intervalo, datas personalizadas)
        const normalizedRecurrence = recurrenceConfig?.enabled
            ? {
                enabled: true,
                mode: ['monthly_days', 'weekly_days', 'interval_days', 'custom_dates'].includes(recurrenceConfig.mode)
                    ? recurrenceConfig.mode
                    : 'monthly_days',
                time: String(recurrenceConfig.time || '09:00'),
                timezone: String(recurrenceConfig.timezone || normalizedConfig.scheduleWindow.timezone || 'America/Sao_Paulo'),
                days_of_month: Array.isArray(recurrenceConfig.days_of_month) ? recurrenceConfig.days_of_month.map(Number) : [1],
                days_of_week: Array.isArray(recurrenceConfig.days_of_week) ? recurrenceConfig.days_of_week.map(Number) : [1],
                interval_days: Math.max(1, Number(recurrenceConfig.interval_days) || 30),
                custom_dates: Array.isArray(recurrenceConfig.custom_dates) ? recurrenceConfig.custom_dates.map(String) : []
            }
            : { enabled: false };

        const nextRunAt = normalizedRecurrence.enabled
            ? computeNextRunAt(normalizedRecurrence, scheduledDate)
            : null;

        // 3. Cria Registro da Campanha no Supabase
        const { data: campaign, error: campError } = await supabase
            .from('campaigns')
            .insert({
                company_id: companyId,
                name: String(name).trim(),
                message_template: String(message || ''),
                target_tags: selectedTags,
                status: baseDelayMs > 0 ? 'scheduled' : 'processing',
                execution_mode: normalizedConfig.antiBan.preset === 'safe' ? 'warmup' : 'standard',
                warmup_config: normalizedConfig,
                cadence_config: normalizedCadence,
                recurrence_config: normalizedRecurrence,
                next_run_at: nextRunAt ? nextRunAt.toISOString() : null,
                total_leads: recipients.length,
                processed_count: 0,
                failed_count: 0,
                stats: {
                    total: recipients.length,
                    processed: 0,
                    sent: 0,
                    failed: 0,
                    ab: { a_sent: 0, b_sent: 0, a_failed: 0, b_failed: 0 }
                },
                scheduled_at: scheduledDate,
                enable_ai_followup: safeAiFollowup,
                followup_agent_id: safeAgentId,
                ai_window_days: safeWindowDays,
                ai_active: true,
                sequence_blocks: normalizedSequenceBlocks,
                ai_materials: normalizedAiMaterials,
                optout_config: normalizedOptoutConfig
            })
            .select()
            .single();

        if (campError) throw campError;

        // 4. Cria Vínculos em campaign_leads (Bulk Insert em chunks)
        const campaignLeadsPayload = recipients.map(r => ({
            company_id: companyId,
            campaign_id: campaign.id,
            lead_id: r.leadId || null,
            phone: r.phone,
            lead_name: r.name || null,
            variables: r.variables || {},
            status: 'pending'
        }));

        const insertedRows = [];
        const DB_CHUNK_SIZE = 100;
        for (let i = 0; i < campaignLeadsPayload.length; i += DB_CHUNK_SIZE) {
            const chunk = campaignLeadsPayload.slice(i, i + DB_CHUNK_SIZE);
            const { data: rows, error: clError } = await supabase
                .from('campaign_leads')
                .insert(chunk)
                .select('id');
            if (clError) throw clError;
            insertedRows.push(...(rows || []));
        }

        // 5. Enfileira Jobs no BullMQ (sem ':' no jobId)
        const splitA = normalizedConfig.abTest.enabled ? normalizedConfig.abTest.splitPercentA : 100;
        const jobs = recipients.map((rec, idx) => {
            const variant = normalizedConfig.abTest.enabled
                ? ((idx % 100) < splitA ? 'A' : 'B')
                : 'A';
            const chosenTemplate = variant === 'B' ? normalizedConfig.abTest.messageB : String(message || '');
            const chosenMedia = variant === 'B'
                ? (normalizedConfig.abTest.mediaB || normalizedConfig.media)
                : normalizedConfig.media;

            return {
                name: `camp_${campaign.id}_${idx}`,
                data: {
                    campaignId: campaign.id,
                    campaignLeadRowId: insertedRows[idx]?.id || null,
                    campaignName: String(name).trim(),
                    companyId,
                    leadId: rec.leadId || null,
                    phone: rec.phone,
                    leadName: rec.name,
                    variables: rec.variables || {},
                    variant,
                    sequenceIndex: idx,
                    messageTemplate: chosenTemplate,
                    media: chosenMedia,
                    enableAiFollowup: safeAiFollowup,
                    followupAgentId: safeAgentId,
                    aiWindowDays: safeWindowDays
                },
                opts: {
                    delay: baseDelayMs,
                    removeOnComplete: true,
                    removeOnFail: { count: 500 }
                }
            };
        });

        const REDIS_CHUNK_SIZE = 500;
        for (let i = 0; i < jobs.length; i += REDIS_CHUNK_SIZE) {
            await campaignQueue.addBulk(jobs.slice(i, i + REDIS_CHUNK_SIZE));
        }

        console.log(`✅ [CAMPAIGN] Disparo "${name}" enfileirado: ${jobs.length} destinatários (A/B: ${normalizedConfig.abTest.enabled}, IA: ${normalizedConfig.aiPersonalization.enabled})`);

        return res.status(201).json({
            success: true,
            campaignId: campaign.id,
            leadsCount: recipients.length,
            scheduled: baseDelayMs > 0,
            message: baseDelayMs > 0
                ? `Campanha agendada para ${recipients.length} destinatários.`
                : `Disparo iniciado para ${recipients.length} destinatários.`
        });

    } catch (error) {
        console.error("❌ [CAMPAIGN] Erro fatal ao criar:", error);
        return res.status(500).json({ error: error.message || "Erro interno ao processar campanha." });
    }
};

// =============================================================================
// ENVIO DE TESTE REAL PARA 1 WHATSAPP (Antes de lançar o disparo em massa)
// =============================================================================
export const sendCampaignTest = async (req, res) => {
    const companyId = req.user.companyId;
    const { phone, name = 'Teste', message, media = null, sequenceBlocks = [], variables = {}, aiPersonalization = null, sessionId: reqSessionId = null } = req.body || {};

    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) return res.status(400).json({ error: "Informe um número de WhatsApp válido (com DDD)." });
    const hasSeqBlocks = Array.isArray(sequenceBlocks) && sequenceBlocks.some(b => b && (String(b.text || b.content || '').trim() || b.url));
    if (!String(message || '').trim() && !media?.url && !hasSeqBlocks) {
        return res.status(400).json({ error: "Informe uma mensagem, mídia ou bloco de sequência para testar." });
    }

    try {
        const sessionId = reqSessionId || await getSessionId(companyId);
        if (!sessionId) return res.status(400).json({ error: "Nenhuma conexão WhatsApp ativa encontrada." });

        let finalMessage = renderCampaignMessage(message, { name, phone: cleanPhone, variables });

        if (aiPersonalization?.enabled && finalMessage) {
            try {
                const { ai, model } = await resolveCompanyGemini(companyId);
                const prompt = `Reescreva a mensagem abaixo para WhatsApp em PT-BR de forma natural e humana (tom: ${aiPersonalization.tone || 'natural'}), mantendo EXATAMENTE a oferta, links, datas e nomes. ${aiPersonalization.instructions ? `Instrução extra: ${aiPersonalization.instructions}` : ''}\nRetorne APENAS a mensagem pronta.\n\nMensagem:\n${finalMessage}`;
                const result = await ai.models.generateContent({ model, contents: prompt, config: { temperature: 0.7 } });
                if (result.text?.trim()) finalMessage = result.text.trim();
            } catch (aiErr) {
                console.warn('⚠️ [CAMPAIGN TEST] Fallback sem IA:', aiErr.message);
            }
        }

        if (media?.url) {
            const tinyInst = media.instruction ? formatTinyInstruction(media.instruction) : '';
            const baseCaption = finalMessage || media.caption || '';
            const composedCaption = media.type === 'ptt_live'
                ? ''
                : [tinyInst, baseCaption].filter(Boolean).join('\n\n');

            await sendMessage({
                sessionId,
                companyId,
                to: cleanPhone,
                type: media.type || 'image',
                url: media.url,
                caption: composedCaption,
                fileName: media.fileName || undefined,
                mimetype: media.mimetype || undefined,
                ptt: media.type === 'ptt_live',
                simulateRecordingSeconds: media.type === 'ptt_live' ? (Number(media.simulateRecordingSeconds) || 3) : undefined,
                origin: 'campaign',
                timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, override_typing_time: 1000 }
            });
            if (media.type === 'ptt_live' && (tinyInst || finalMessage)) {
                const pttFollowText = [tinyInst, finalMessage].filter(Boolean).join('\n\n');
                await sendMessage({
                    sessionId, companyId, to: cleanPhone, type: 'text', content: pttFollowText, origin: 'campaign',
                    timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, override_typing_time: 1000 }
                });
            }
        } else if (finalMessage) {
            await sendMessage({
                sessionId,
                companyId,
                to: cleanPhone,
                type: 'text',
                content: finalMessage,
                origin: 'campaign',
                timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, override_typing_time: 1000 }
            });
        }

        if (hasSeqBlocks) {
            await campaignOptoutService.sendCampaignSequenceBlocks({
                sessionId,
                companyId,
                to: cleanPhone,
                blocks: sequenceBlocks,
                renderTextFn: (raw) => renderCampaignMessage(raw, { name, phone: cleanPhone, variables }),
                origin: 'campaign',
                skipPresence: true
            });
        }

        return res.json({ success: true, previewSent: finalMessage, to: cleanPhone });
    } catch (error) {
        console.error("❌ [CAMPAIGN TEST] Erro:", error);
        return res.status(500).json({ error: error.message || "Falha ao enviar teste." });
    }
};

// =============================================================================
// ASSISTENTE IA DE COPY (Gera Spintax + Variante B para Teste A/B)
// =============================================================================
export const aiRewriteCampaignCopy = async (req, res) => {
    const companyId = req.user.companyId;
    const { message = '', mode = 'spintax', tone = 'consultivo', context = '' } = req.body || {};

    if (!String(message || '').trim() && !String(context || '').trim()) {
        return res.status(400).json({ error: "Escreva uma mensagem base ou um contexto para a IA trabalhar." });
    }

    try {
        const { ai, model } = await resolveCompanyGemini(companyId);

        let prompt = '';
        if (mode === 'variant_b') {
            prompt = `Crie uma VARIANTE B alternativa para Teste A/B de WhatsApp em PT-BR (tom: ${tone}) baseada na Variante A abaixo. Use uma abordagem/gancho diferente, mantenha variáveis como {{primeiro_nome}} se existirem e pode usar Spintax {opção1|opção2}. Retorne APENAS o texto da Variante B.\n\nVariante A:\n${message}`;
        } else if (mode === 'spintax') {
            prompt = `Aprimore a mensagem abaixo para disparo humanizado no WhatsApp (PT-BR, tom: ${tone}), adicionando variações naturais em formato Spintax (ex: {Oi|Olá|Tudo bem}) em saudações e trechos-chave para que cada envio seja diferente. Preserve todas as variáveis {{...}} e links. Retorne APENAS a mensagem pronta.\n\nMensagem base:\n${message || context}`;
        } else {
            prompt = `Crie uma mensagem persuasiva e humana para disparo de WhatsApp em PT-BR (tom: ${tone}) com Spintax natural {opção1|opção2} e variável {{primeiro_nome}}.\nContexto/Oferta: ${context || message}\nRetorne APENAS a mensagem pronta.`;
        }

        const result = await ai.models.generateContent({ model, contents: prompt, config: { temperature: 0.8 } });
        return res.json({ success: true, text: (result.text || '').trim() });
    } catch (error) {
        console.error("❌ [CAMPAIGN AI] Erro:", error);
        return res.status(500).json({ error: error.message || "Falha ao gerar texto com IA." });
    }
};

// =============================================================================
// CONTROLE DE STATUS (Pausar / Retomar / Cancelar) & RELATÓRIO REAL
// =============================================================================
export const updateCampaignStatus = async (req, res) => {
    const companyId = req.user.companyId;
    const { id } = req.params;
    const { status } = req.body || {};

    if (!['processing', 'paused', 'cancelled', 'stopped'].includes(status)) {
        return res.status(400).json({ error: "Status inválido. Use processing, paused, stopped ou cancelled." });
    }

    try {
        const isHardStop = status === 'stopped' || status === 'cancelled';
        const nowIso = new Date().toISOString();

        const updatePayload = {
            status,
            ai_active: isHardStop ? false : true,
            ...(isHardStop ? { stopped_at: nowIso, next_run_at: null } : { stopped_at: null }),
            updated_at: nowIso
        };

        const { data, error } = await supabase
            .from('campaigns')
            .update(updatePayload)
            .eq('id', id)
            .eq('company_id', companyId)
            .select()
            .single();

        if (error || !data) return res.status(404).json({ error: "Campanha não encontrada." });

        // Se o usuário clicou em STOP (Encerrar definitivamente):
        // 1. Encerra todas as cadências ativas desta campanha
        // 2. Revoga autorização da IA para TODOS os leads desta campanha (RAM + Redis + Supabase)
        if (isHardStop) {
            await supabase
                .from('campaign_cadence_enrollments')
                .update({ status: 'cancelled', next_send_at: null, updated_at: nowIso })
                .eq('campaign_id', id)
                .eq('company_id', companyId)
                .eq('status', 'active');

            const { data: campLeads } = await supabase
                .from('campaign_leads')
                .select('phone, leads(phone)')
                .eq('campaign_id', id)
                .limit(5000);

            const phones = new Set();
            for (const row of campLeads || []) {
                const ld = Array.isArray(row.leads) ? row.leads[0] : row.leads;
                const p = normalizePhone(ld?.phone || row.phone);
                if (p) phones.add(p);
            }

            leadTracker.revokeCampaignFromRam(companyId, id);

            // Revoga em lotes assíncronos sem travar a resposta HTTP
            const phoneList = Array.from(phones);
            for (let i = 0; i < phoneList.length; i += 25) {
                await Promise.all(
                    phoneList.slice(i, i + 25).map(p => aiStateStore.revokeLeadAuthorization(companyId, p).catch(() => {}))
                );
            }

            console.log(`🛑 [CAMPAIGN STOP] Campanha ${id} encerrada definitivamente (ai_active=false, ${phoneList.length} leads revogados).`);
        } else {
            console.log(`🟢 [CAMPAIGN STATUS] Campanha ${id} -> ${status} (ai_active=true — IA continua respondendo todos os leads).`);
        }

        return res.json({ success: true, campaign: data });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Falha ao atualizar status." });
    }
};

export const getCampaignOptouts = async (req, res) => {
    const companyId = req.user.companyId;
    const { id } = req.params;
    try {
        let query = supabase
            .from('campaign_optouts')
            .select('*')
            .eq('company_id', companyId)
            .order('opted_out_at', { ascending: false })
            .limit(200);

        if (id && id !== 'all') {
            query = query.or(`campaign_id.eq.${id},flow_id.eq.${id},and(campaign_id.is.null,flow_id.is.null)`);
        }

        const { data, error } = await query;
        if (error) throw error;
        return res.json({ success: true, optouts: data || [] });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Falha ao listar cancelados." });
    }
};

export const addCampaignOptout = async (req, res) => {
    const companyId = req.user.companyId;
    const { id } = req.params;
    const { phone, leadName = null, reason = 'manual' } = req.body || {};
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) return res.status(400).json({ error: "Telefone inválido." });

    try {
        const result = await campaignOptoutService.markLeadOptedOut({
            companyId,
            campaignId: id && id !== 'all' ? id : null,
            phone: cleanPhone,
            leadName,
            reason
        });
        return res.json({ success: true, ...result });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Falha ao adicionar à lista de cancelados." });
    }
};

export const reactivateCampaignOptout = async (req, res) => {
    const companyId = req.user.companyId;
    const { optoutId } = req.params;
    try {
        const { data, error } = await supabase
            .from('campaign_optouts')
            .update({
                status: 'reactivated',
                reactivated_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            })
            .eq('id', optoutId)
            .eq('company_id', companyId)
            .select()
            .single();
        if (error) throw error;
        return res.json({ success: true, optout: data });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Falha ao reativar lead." });
    }
};

export const getCampaignReport = async (req, res) => {
    const companyId = req.user.companyId;
    const { id } = req.params;

    try {
        const [
            { data: campaign, error: cErr },
            { data: rows },
            { count: sentCount },
            { count: failedCount },
            { count: pendingCount }
        ] = await Promise.all([
            supabase.from('campaigns').select('*').eq('id', id).eq('company_id', companyId).single(),
            supabase
                .from('campaign_leads')
                .select('id, lead_id, phone, lead_name, status, sent_at, error_log, leads(name, phone)')
                .eq('campaign_id', id)
                .order('sent_at', { ascending: false, nullsFirst: false })
                .limit(100),
            supabase.from('campaign_leads').select('id', { count: 'exact', head: true }).eq('campaign_id', id).eq('status', 'sent'),
            supabase.from('campaign_leads').select('id', { count: 'exact', head: true }).eq('campaign_id', id).eq('status', 'failed'),
            supabase.from('campaign_leads').select('id', { count: 'exact', head: true }).eq('campaign_id', id).eq('status', 'pending')
        ]);

        if (cErr || !campaign) return res.status(404).json({ error: "Campanha não encontrada." });

        const counts = {
            pending: Number(pendingCount || 0),
            sent: Number(sentCount || 0),
            failed: Number(failedCount || 0)
        };

        return res.json({
            success: true,
            campaign,
            counts,
            recentLogs: rows || []
        });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Falha ao carregar relatório." });
    }
};

export const deleteCampaign = async (req, res) => {
    const companyId = req.user.companyId;
    const { id } = req.params;

    try {
        // Verifica pertencimento multi-tenant antes de excluir
        const { data: existing } = await supabase
            .from('campaigns')
            .select('id')
            .eq('id', id)
            .eq('company_id', companyId)
            .maybeSingle();

        if (!existing) return res.status(404).json({ error: "Campanha não encontrada." });

        // Revoga RAM + Redis antes de excluir campaign_leads
        const { data: campLeadsToRevoke } = await supabase
            .from('campaign_leads')
            .select('phone, leads(phone)')
            .eq('campaign_id', id)
            .limit(5000);
        leadTracker.revokeCampaignFromRam(companyId, id);
        const phonesToRevoke = new Set();
        for (const r of (campLeadsToRevoke || [])) {
            const ld = Array.isArray(r.leads) ? r.leads[0] : r.leads;
            const p = normalizePhone(ld?.phone || r.phone);
            if (p) phonesToRevoke.add(p);
        }
        const revokeList = Array.from(phonesToRevoke);
        for (let i = 0; i < revokeList.length; i += 25) {
            await Promise.all(revokeList.slice(i, i + 25).map(p => aiStateStore.revokeLeadAuthorization(companyId, p).catch(() => {})));
        }

        await supabase.from('campaign_cadence_enrollments').delete().eq('campaign_id', id).catch?.(() => {});
        await supabase.from('campaign_leads').delete().eq('campaign_id', id);
        const { error } = await supabase
            .from('campaigns')
            .delete()
            .eq('id', id)
            .eq('company_id', companyId);

        if (error) throw error;
        return res.json({ success: true, deletedId: id });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Falha ao excluir campanha." });
    }
};

export const retryCampaign = async (req, res) => {
    const companyId = req.user.companyId;
    const { id } = req.params;
    const {
        name,
        message,
        ignoreWindow = true,
        onlyFailed = true
    } = req.body || {};

    try {
        const { data: campaign, error: cErr } = await supabase
            .from('campaigns')
            .select('*')
            .eq('id', id)
            .eq('company_id', companyId)
            .single();

        if (cErr || !campaign) {
            return res.status(404).json({ error: "Campanha não encontrada." });
        }

        const nextName = String(name || campaign.name || 'Campanha').trim();
        const nextMessage = message !== undefined ? String(message) : (campaign.message_template || '');
        const cfg = campaign.warmup_config || {};
        const nextCfg = {
            ...cfg,
            ...(ignoreWindow
                ? { scheduleWindow: { ...(cfg.scheduleWindow || {}), enabled: false } }
                : {})
        };

        let leadsQuery = supabase
            .from('campaign_leads')
            .select('id, lead_id, phone, lead_name, variables, status, leads(name, phone)')
            .eq('campaign_id', id);

        if (onlyFailed) {
            leadsQuery = leadsQuery.in('status', ['failed', 'pending']);
        }

        const { data: rows, error: lErr } = await leadsQuery;
        if (lErr) throw lErr;

        const { data: optRows } = await supabase
            .from('campaign_optouts')
            .select('phone, campaign_id, flow_id')
            .eq('company_id', companyId)
            .eq('status', 'opted_out');
        const optedOutSet = new Set();
        for (const o of (optRows || [])) {
            const isGlobal = !o.campaign_id && !o.flow_id;
            if (!isGlobal && o.campaign_id !== id) continue;
            for (const v of campaignOptoutService.normalizePhoneVariants(o.phone)) optedOutSet.add(v);
        }

        const eligible = (rows || []).filter(r => {
            const leadObj = Array.isArray(r?.leads) ? r.leads[0] : r?.leads;
            const p = normalizePhone(leadObj?.phone || r?.phone);
            return p && !optedOutSet.has(p);
        });
        if (eligible.length === 0) {
            return res.status(400).json({ error: "Nenhum destinatário pendente ou com falha encontrado para reenviar." });
        }

        const eligibleIds = eligible.map(r => r.id);
        for (let i = 0; i < eligibleIds.length; i += 200) {
            await supabase
                .from('campaign_leads')
                .update({ status: 'pending', error_log: null, sent_at: null })
                .in('id', eligibleIds.slice(i, i + 200));
        }

        const currentSent = onlyFailed ? Number(campaign.stats?.sent || 0) : 0;
        const totalLeads = onlyFailed ? (currentSent + eligible.length) : eligible.length;
        const nextStats = {
            ...(campaign.stats || {}),
            total: totalLeads,
            sent: currentSent,
            failed: 0,
            processed: currentSent,
            ab: {
                a_sent: onlyFailed ? Number(campaign.stats?.ab?.a_sent || 0) : 0,
                b_sent: onlyFailed ? Number(campaign.stats?.ab?.b_sent || 0) : 0,
                a_failed: 0,
                b_failed: 0
            }
        };

        await supabase
            .from('campaigns')
            .update({
                name: nextName,
                message_template: nextMessage,
                warmup_config: nextCfg,
                status: 'processing',
                ai_active: true,
                stopped_at: null,
                scheduled_at: null,
                failed_count: 0,
                processed_count: currentSent,
                stats: nextStats,
                updated_at: new Date()
            })
            .eq('id', id)
            .eq('company_id', companyId);

        const abTest = nextCfg.abTest || { enabled: false, messageB: '', splitPercentA: 100 };
        const useAb = Boolean(abTest.enabled && String(abTest.messageB || '').trim());
        const splitA = Math.max(10, Math.min(90, Number(abTest.splitPercentA || 50)));
        const media = nextCfg.media || null;

        const nowTs = Date.now();
        const jobsToEnqueue = eligible.map((row, i) => {
            const isVariantB = useAb && (((i * 37) % 100) >= splitA);
            const variant = isVariantB ? 'B' : 'A';
            const tpl = isVariantB ? abTest.messageB : nextMessage;
            const jobMedia = isVariantB && abTest.mediaB?.url ? abTest.mediaB : media;
            const leadObj = Array.isArray(row.leads) ? row.leads[0] : row.leads;

            return {
                name: `camp_${id}_retry_${nowTs}_${i}`,
                data: {
                    campaignId: id,
                    campaignLeadRowId: row.id,
                    campaignName: nextName,
                    companyId,
                    leadId: row.lead_id,
                    phone: leadObj?.phone || row.phone,
                    leadName: leadObj?.name || row.lead_name || 'Cliente',
                    variables: row.variables || {},
                    variant,
                    sequenceIndex: i,
                    messageTemplate: tpl,
                    media: jobMedia,
                    enableAiFollowup: Boolean(campaign.enable_ai_followup),
                    followupAgentId: campaign.followup_agent_id || null,
                    aiWindowDays: Number(campaign.ai_window_days || 7)
                },
                opts: {
                    delay: 0,
                    removeOnComplete: true,
                    removeOnFail: { count: 500 }
                }
            };
        });

        for (let i = 0; i < jobsToEnqueue.length; i += 100) {
            await campaignQueue.addBulk(jobsToEnqueue.slice(i, i + 100));
        }
        const enqueued = jobsToEnqueue.length;

        console.log(`🔁 [CAMPAIGN] Re-disparo imediato iniciado para "${nextName}" (${enqueued} destinatários).`);
        return res.json({ success: true, campaignId: id, enqueued });
    } catch (error) {
        console.error("❌ [CAMPAIGN] Erro ao reenviar campanha:", error);
        return res.status(500).json({ error: error.message || "Falha ao reenviar campanha." });
    }
};

export const reanalyzeCampaign = async (req, res) => {
    const companyId = req.user.companyId;
    const { id } = req.params;
    const { autoResume = true } = req.body || {};

    try {
        const result = await reanalyzeCampaignConversations({
            companyId,
            campaignId: id,
            autoResume: Boolean(autoResume)
        });
        return res.json({ success: true, result });
    } catch (error) {
        console.error("❌ [CAMPAIGN] Erro ao reanalisar conversas da campanha:", error);
        return res.status(500).json({ error: error.message || "Falha ao reanalisar conversas." });
    }
};
