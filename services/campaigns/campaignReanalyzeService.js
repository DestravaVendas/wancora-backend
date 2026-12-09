// =============================================================================
// 🔍 CAMPAIGN REANALYZE SERVICE — Reanálise Completa & Retomada Imediata pela IA
// =============================================================================
// Ao clicar no botão "Reanalisar IA" em uma campanha:
//   1. Busca TODOS os leads disparados daquela campanha (sem limite de 24h).
//   2. Carrega toda a conversa real de cada lead (incluindo @lid via identity_map
//      e variantes BR 8/9 dígitos).
//   3. Classifica cada conversa com precisão (Regras determinísticas + IA Gemini BYOK
//      para casos ambíguos):
//        - `refusal`     -> Recusa/Sem interesse (move para Lista de Cancelados + despedida educada se última msg for do lead)
//        - `interested`  -> Interesse real (reidrata LeadTracker + retoma IA se última msg for do lead)
//        - `needs_reply` -> Dúvida/conversa aberta aguardando resposta (retoma IA independente de >24h)
//        - `polite`      -> Apenas educação / já respondido por nós
//        - `no_reply`    -> Lead ainda não respondeu
//   4. Quando `autoResume = true`, retoma as conversas pendentes de forma escalonada
//      (delay anti-ban de 4-7s entre leads) sem bloquear a resposta HTTP.
// =============================================================================

import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import { campaignOptoutService } from './campaignOptoutService.js';
import { leadTracker } from '../tracking/leadTracker.js';
import { aiStateStore } from '../ai/aiStateStore.js';
import { internalProcessAI } from '../scheduler/sentinel.js';
import { getSessionId } from '../../controllers/whatsappController.js';
import { Logger } from '../../utils/logger.js';
import getRedisClient from '../redisClient.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const delay = (ms) => new Promise(r => setTimeout(r, ms));
const withTimeout = (promise, ms = 18000) => {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timeout Gemini Reanalyze (${ms}ms)`)), ms);
            if (typeof timer.unref === 'function') timer.unref();
        })
    ]).finally(() => clearTimeout(timer));
};
const activeReanalyzeCampaigns = new Set();
const recentlyResumedMsgIds = new Map(); // msgId -> ts (evita responder 2x à mesma mensagem em cliques repetidos)

const acquireReanalyzeLock = async (campaignId) => {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            const ok = await redis.set(`lock:reanalyze:${campaignId}`, '1', 'EX', 1800, 'NX');
            return ok === 'OK';
        } catch {}
    }
    if (activeReanalyzeCampaigns.has(campaignId)) return false;
    activeReanalyzeCampaigns.add(campaignId);
    return true;
};

const releaseReanalyzeLock = async (campaignId) => {
    activeReanalyzeCampaigns.delete(campaignId);
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try { await redis.del(`lock:reanalyze:${campaignId}`); } catch {}
    }
};

const wasRecentlyResumed = (key) => {
    const ts = recentlyResumedMsgIds.get(key);
    if (!ts) return false;
    if (Date.now() - ts > 6 * 60 * 60 * 1000) {
        recentlyResumedMsgIds.delete(key);
        return false;
    }
    return true;
};

const markRecentlyResumed = (key) => {
    recentlyResumedMsgIds.set(key, Date.now());
    if (recentlyResumedMsgIds.size > 5000) {
        const oldest = recentlyResumedMsgIds.keys().next().value;
        if (oldest) recentlyResumedMsgIds.delete(oldest);
    }
};

const buildNaturalFarewell = async (companyId, leadName, farewellInstruction = '') => {
    const firstName = String(leadName || '').trim().split(/\s+/)[0];
    const greeting = firstName && firstName.length >= 2 && !/^\d+$/.test(firstName) ? `Perfeito, ${firstName}!` : 'Perfeito!';
    const fallback = `${greeting} Agradeço pelo retorno, fico à disposição caso precise no futuro. Tenha um ótimo dia!`;
    if (!farewellInstruction || !String(farewellInstruction).trim()) return fallback;

    try {
        const cfg = await aiStateStore.getCompanyAIConfig(companyId);
        const apiKey = (cfg?.aiConfig?.apiKey || process.env.API_KEY || process.env.GEMINI_API_KEY || '').trim();
        if (!apiKey || apiKey.length < 10) return fallback;
        const ai = new GoogleGenAI({ apiKey });
        const resp = await withTimeout(ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: [{ role: 'user', parts: [{ text: `Escreva UMA única frase curta e educada de despedida no WhatsApp para o cliente "${firstName || 'cliente'}" que disse não ter interesse. Siga esta orientação: "${String(farewellInstruction).trim()}". PROIBIDO insistir ou fazer perguntas. Retorne apenas a frase pronta.` }] }],
            config: { temperature: 0.3 }
        }), 15000);
        const generated = String(resp?.text || '').replace(/^["']|["']$/g, '').trim();
        if (generated && generated.length >= 10 && generated.length <= 280) return generated;
    } catch {}
    return fallback;
};

const normalizePhoneDigits = (raw) => {
    const d = String(raw || '').split('@')[0].replace(/\D/g, '');
    return d.length >= 10 && d.length <= 15 ? d : '';
};

/**
 * Classificação em lote via Gemini BYOK para conversas que não caíram em regex óbvio.
 * Retorna Map<phone, { category: 'interested'|'refusal'|'needs_reply'|'polite', summary: string }>.
 */
const classifyAmbiguousWithGemini = async (companyId, ambiguousItems = []) => {
    const resultMap = new Map();
    if (!ambiguousItems.length) return resultMap;

    const cfg = await aiStateStore.getCompanyAIConfig(companyId).catch(() => null);
    const apiKey = (cfg?.aiConfig?.apiKey || process.env.API_KEY || process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey || apiKey.length < 10) return resultMap;

    const ai = new GoogleGenAI({ apiKey });

    // Processa em lotes de até 15 conversas por chamada com try/catch individual por lote
    for (let i = 0; i < ambiguousItems.length; i += 15) {
        try {
            const batch = ambiguousItems.slice(i, i + 15);
            const payloadText = batch.map((item, idx) => {
                const transcript = item.messages
                    .slice(-8)
                    .map(m => `${m.from_me ? 'NOSSA_IA' : 'LEAD'}: ${String(m.content || '').slice(0, 180)}`)
                    .join('\n');
                return `[#${idx} | phone=${item.phone} | nome=${item.name}]\n${transcript}`;
            }).join('\n\n---\n\n');

            const prompt = `Você é um auditor comercial especialista em prospecção WhatsApp.
Classifique CADA conversa abaixo em UMA das 4 categorias exatas:
- "interested": o lead demonstrou interesse real (perguntou preço/como funciona, pediu material/proposta, quis agendar, pediu para falar com especialista).
- "refusal": o lead recusou, disse que não tem interesse, não precisa, já tem fornecedor, pediu para parar/remover ou deu um "não" claro/educado.
- "needs_reply": o lead fez uma pergunta ou comentário que ainda exige resposta nossa, sem ter recusado nem fechado interesse claro.
- "polite": o lead apenas respondeu por educação ("ok", "obrigado", "bom dia", "valeu") ou a conversa já foi encerrada educadamente.

Retorne EXCLUSIVAMENTE um JSON array válido neste formato:
[{"phone":"...","category":"interested|refusal|needs_reply|polite","summary":"resumo curto em 1 frase"}]

CONVERSAS:
${payloadText}`;

            const resp = await withTimeout(ai.models.generateContent({
                model: 'gemini-3.5-flash-lite',
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                config: {
                    temperature: 0.1,
                    responseMimeType: 'application/json'
                }
            }), 20000);

            const raw = String(resp?.text || '').replace(/```json|```/gi, '').trim();
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                for (const row of parsed) {
                    const p = normalizePhoneDigits(row?.phone);
                    const cat = String(row?.category || '').toLowerCase();
                    if (p && ['interested', 'refusal', 'needs_reply', 'polite'].includes(cat)) {
                        resultMap.set(p, {
                            category: cat,
                            summary: String(row?.summary || '').slice(0, 180)
                        });
                    }
                }
            }
        } catch (err) {
            console.warn(`⚠️ [REANALYZE] Lote ${i / 15 + 1} em fallback heurístico:`, err?.message || err);
        }
    }

    return resultMap;
};

/**
 * Reanalisa TODOS os leads de uma campanha (sem limite de 24h), classifica toda a conversa,
 * move recusas para Lista de Cancelados e (se `autoResume = true`) retoma conversas pendentes
 * ou envia despedida educada pela IA de forma escalonada (anti-ban).
 */
export const reanalyzeCampaignConversations = async ({
    companyId,
    campaignId,
    autoResume = true
}) => {
    if (!companyId || !campaignId) throw new Error('companyId e campaignId são obrigatórios.');

    const { data: campaign, error: campErr } = await supabase
        .from('campaigns')
        .select('*')
        .eq('id', campaignId)
        .eq('company_id', companyId)
        .single();

    if (campErr || !campaign) throw new Error('Campanha não encontrada.');

    const isStopped = campaign.ai_active === false || campaign.status === 'stopped' || campaign.status === 'cancelled';

    // 1. Busca TODOS os leads disparados nesta campanha (sem corte de 24h)
    const { data: campLeads, error: leadsErr } = await supabase
        .from('campaign_leads')
        .select('id, lead_id, phone, lead_name, sent_at, leads(id, name, phone, bot_status, tags)')
        .eq('campaign_id', campaignId)
        .eq('status', 'sent')
        .order('sent_at', { ascending: false })
        .limit(500);

    if (leadsErr) throw leadsErr;

    const leadMap = new Map(); // canonicalPhone -> { phone, variants, leadId, name, botStatus, sentAt }
    const allPhoneVariants = new Set();

    for (const row of campLeads || []) {
        const ld = Array.isArray(row.leads) ? row.leads[0] : row.leads;
        const rawPhone = normalizePhoneDigits(ld?.phone || row.phone);
        if (!rawPhone) continue;
        const variants = campaignOptoutService.normalizePhoneVariants(rawPhone);
        const canon = variants[0] || rawPhone;
        if (!leadMap.has(canon)) {
            leadMap.set(canon, {
                phone: rawPhone,
                canon,
                variants,
                leadId: ld?.id || row.lead_id || null,
                name: ld?.name || row.lead_name || rawPhone,
                botStatus: ld?.bot_status || 'active',
                sentAt: row.sent_at
            });
        }
        for (const v of variants) allPhoneVariants.add(v);
    }

    if (leadMap.size === 0) {
        return {
            campaignId,
            campaignName: campaign.name,
            campaignStopped: isStopped,
            totalLeads: 0,
            analyzedWithReplies: 0,
            interested: [],
            needsReply: [],
            refused: [],
            polite: [],
            noReplyCount: 0,
            scheduledResumes: 0,
            scheduledFarewells: 0
        };
    }

    // 2. Resolve @lid associados via identity_map + carrega opt-outs existentes
    const jidList = Array.from(allPhoneVariants).map(v => `${v}@s.whatsapp.net`);
    const [{ data: idMaps }, { data: existingOptouts }] = await Promise.all([
        supabase
            .from('identity_map')
            .select('lid_jid, phone_jid')
            .eq('company_id', companyId)
            .in('phone_jid', jidList.slice(0, 1000)),
        supabase
            .from('campaign_optouts')
            .select('phone, status')
            .eq('company_id', companyId)
            .eq('status', 'opted_out')
    ]);

    const optedOutSet = new Set();
    for (const o of existingOptouts || []) {
        for (const v of campaignOptoutService.normalizePhoneVariants(o.phone)) optedOutSet.add(v);
    }

    const jidToCanon = new Map();
    const allQueryJids = new Set();
    for (const [canon, info] of leadMap.entries()) {
        for (const v of info.variants) {
            const jid = `${v}@s.whatsapp.net`;
            jidToCanon.set(jid, canon);
            allQueryJids.add(jid);
        }
    }
    for (const row of idMaps || []) {
        if (row.lid_jid && row.phone_jid) {
            const c = jidToCanon.get(row.phone_jid);
            if (c) {
                jidToCanon.set(row.lid_jid, c);
                allQueryJids.add(row.lid_jid);
            }
        }
    }

    // 3. Busca TODA a conversa desses leads (em chunks de JIDs, sem limite de 24h)
    const jidArray = Array.from(allQueryJids);
    const msgsByCanon = new Map();
    const minDateIso = campaign.created_at
        ? new Date(new Date(campaign.created_at).getTime() - 24 * 60 * 60 * 1000).toISOString()
        : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    for (let i = 0; i < jidArray.length; i += 30) {
        const chunk = jidArray.slice(i, i + 30);
        const { data: msgRows } = await supabase
            .from('messages')
            .select('id, whatsapp_id, remote_jid, content, from_me, created_at, message_type, session_id')
            .eq('company_id', companyId)
            .in('remote_jid', chunk)
            .gte('created_at', minDateIso)
            .order('created_at', { ascending: true })
            .limit(3000);

        for (const m of msgRows || []) {
            const c = jidToCanon.get(m.remote_jid);
            if (!c) continue;
            if (!msgsByCanon.has(c)) msgsByCanon.set(c, []);
            msgsByCanon.get(c).push(m);
        }
    }

    // 4. Pré-classificação determinística + separação de ambíguos para Gemini BYOK
    const preClassified = new Map(); // canon -> { category, summary, lastMsg, lastLeadMsg, messages }
    const ambiguousItems = [];
    let noReplyCount = 0;

    for (const [canon, info] of leadMap.entries()) {
        const msgs = (msgsByCanon.get(canon) || []).slice(-20);
        const leadMsgs = msgs.filter(m => m.from_me === false && String(m.content || '').trim().length > 0);
        if (leadMsgs.length === 0) {
            noReplyCount++;
            continue;
        }

        const lastMsg = msgs[msgs.length - 1];
        const lastLeadMsg = leadMsgs[leadMsgs.length - 1];
        const waitingOurReply = lastMsg?.from_me === false;

        // Varre da mensagem mais recente do lead para a mais antiga
        let detCategory = null;
        for (let k = leadMsgs.length - 1; k >= 0; k--) {
            const txt = String(leadMsgs[k].content || '').trim();
            if (campaignOptoutService.detectRefusalOrDisinterest(txt)) {
                detCategory = 'refusal';
                break;
            }
            if (campaignOptoutService.looksLikeExplicitInterest(txt)) {
                detCategory = 'interested';
                break;
            }
        }

        if (detCategory) {
            preClassified.set(canon, {
                category: detCategory,
                summary: String(lastLeadMsg.content || '').slice(0, 160),
                waitingOurReply,
                lastMsg,
                lastLeadMsg,
                messages: msgs
            });
        } else {
            ambiguousItems.push({
                canon,
                phone: info.phone,
                name: info.name,
                waitingOurReply,
                lastMsg,
                lastLeadMsg,
                messages: msgs
            });
        }
    }

    // Classifica casos ambíguos com IA Gemini (BYOK)
    const aiMap = await classifyAmbiguousWithGemini(companyId, ambiguousItems);
    for (const item of ambiguousItems) {
        const aiRes = aiMap.get(item.phone) || aiMap.get(item.canon);
        const fallbackCat = item.waitingOurReply ? 'needs_reply' : 'polite';
        preClassified.set(item.canon, {
            category: aiRes?.category || fallbackCat,
            summary: aiRes?.summary || String(item.lastLeadMsg?.content || '').slice(0, 160),
            waitingOurReply: item.waitingOurReply,
            lastMsg: item.lastMsg,
            lastLeadMsg: item.lastLeadMsg,
            messages: item.messages
        });
    }

    // 5. Aplica ações: opt-out imediato para recusas + monta fila de retomada escalonada para a IA
    const interested = [];
    const needsReply = [];
    const refused = [];
    const polite = [];
    const resumeQueue = []; // { info, cls, mode: 'resume' | 'farewell' }

    // Tabela `campaigns` guarda o sessionId em `warmup_config.sessionId` (não existe coluna `session_id`)
    const activeSessionId = campaign.warmup_config?.sessionId || await getSessionId(companyId).catch(() => null);
    const optoutCfg = campaign.optout_config || {};

    for (const [canon, cls] of preClassified.entries()) {
        const info = leadMap.get(canon);
        if (!info) continue;

        const baseEntry = {
            phone: info.phone,
            name: info.name,
            lastMessage: String(cls.lastLeadMsg?.content || '').slice(0, 160),
            summary: cls.summary,
            waitingOurReply: cls.waitingOurReply,
            lastMessageAt: cls.lastLeadMsg?.created_at || null,
            action: 'none'
        };

        if (cls.category === 'refusal') {
            const alreadyOpted = info.variants.some(v => optedOutSet.has(v));
            if (!alreadyOpted) {
                await campaignOptoutService.markLeadOptedOut({
                    companyId,
                    campaignId: campaign.id,
                    leadId: info.leadId,
                    phone: info.phone,
                    leadName: info.name,
                    reason: 'reanalyze_refusal',
                    lastMessage: cls.lastLeadMsg?.content || ''
                }).catch(() => {});
                for (const v of info.variants) optedOutSet.add(v);
                baseEntry.action = 'moved_to_optout';
            } else {
                baseEntry.action = 'already_optout';
            }

            // Se a última mensagem foi do cliente (recusou e ainda não nos despedimos) e autoResume=true, agenda despedida educada!
            if (autoResume && !isStopped && activeSessionId && cls.waitingOurReply && info.botStatus !== 'off' && info.botStatus !== 'paused') {
                baseEntry.action = 'optout_and_farewell_scheduled';
                resumeQueue.push({ info, cls, mode: 'farewell' });
            }
            refused.push(baseEntry);
        } else if (cls.category === 'interested' || cls.category === 'needs_reply') {
            // Reidrata LeadTracker + aiStateStore (TTL 365 dias) para a IA reconhecer imediatamente este lead
            leadTracker.upsertLeadContext(companyId, {
                lead_id: info.leadId,
                lead_name: info.name,
                phone: info.phone,
                jid: `${info.phone}@s.whatsapp.net`,
                session_id: activeSessionId,
                campaign_id: campaign.id,
                campaign_name: campaign.name || 'Campanha',
                agent_id: campaign.followup_agent_id || null,
                ai_authorized: campaign.enable_ai_followup !== false,
                source: 'campaign',
                offer_context: campaign.message_template || ''
            });
            await aiStateStore.authorizeLead(companyId, info.phone, {
                source: 'campaign',
                campaignId: campaign.id,
                campaignName: campaign.name || 'Campanha',
                agentId: campaign.followup_agent_id || null,
                offerContext: campaign.message_template || '',
                ttlSeconds: 365 * 86400
            }).catch(() => {});

            if (autoResume && !isStopped && activeSessionId && cls.waitingOurReply && info.botStatus !== 'off' && info.botStatus !== 'paused') {
                baseEntry.action = 'ai_resume_scheduled';
                resumeQueue.push({ info, cls, mode: 'resume' });
            } else if (!cls.waitingOurReply) {
                baseEntry.action = 'already_answered';
            } else if (isStopped) {
                baseEntry.action = 'campaign_stopped';
            }

            if (cls.category === 'interested') interested.push(baseEntry);
            else needsReply.push(baseEntry);
        } else {
            baseEntry.action = cls.waitingOurReply ? 'polite_no_push' : 'already_answered';
            polite.push(baseEntry);
        }
    }

    // 6. Dispara a fila de retomada / despedida educada em background (escalonada 4–7s anti-ban)
    if (resumeQueue.length > 0 && activeSessionId) {
        const lockAcquired = await acquireReanalyzeLock(campaign.id);
        if (!lockAcquired) {
            console.log(`⏳ [REANALYZE] Campanha "${campaign.name}" já possui uma retomada em andamento. Ignorando disparo duplicado.`);
        } else {
            const queueSnapshot = [...resumeQueue];
            setImmediate(async () => {
                console.log(`🔄 [REANALYZE] Iniciando retomada escalonada de ${queueSnapshot.length} conversa(s) da campanha "${campaign.name}"...`);
                try {
                    for (let i = 0; i < queueSnapshot.length; i++) {
                        const { info, cls, mode } = queueSnapshot[i];
                        try {
                            const targetJid = cls.lastLeadMsg?.remote_jid || `${info.phone}@s.whatsapp.net`;
                            const msgSession = cls.lastLeadMsg?.session_id || activeSessionId;
                            const dedupMsgKey = `${companyId}:${cls.lastLeadMsg?.whatsapp_id || cls.lastLeadMsg?.id || info.phone}`;

                            if (wasRecentlyResumed(dedupMsgKey)) continue;

                            // Respeita pausa humana ativa e blacklist
                            const [ignored, pauseState] = await Promise.all([
                                aiStateStore.isContactIgnored(companyId, targetJid).catch(() => false),
                                aiStateStore.isAIPaused(companyId, targetJid).catch(() => ({ paused: false }))
                            ]);
                            if (ignored || pauseState?.paused) continue;

                            if (i > 0) await delay(4000 + Math.floor(Math.random() * 3000));
                            markRecentlyResumed(dedupMsgKey);

                            // Modo `farewell`: envia 1 frase natural de despedida educada + material de despedida se configurado
                            if (mode === 'farewell') {
                                const farewellText = await buildNaturalFarewell(companyId, info.name, optoutCfg.farewell_instruction);
                                const { sendMessage } = await import('../baileys/sender.js');
                                await sendMessage({
                                    sessionId: msgSession,
                                    companyId,
                                    to: targetJid,
                                    type: 'text',
                                    content: farewellText,
                                    origin: 'ai',
                                    timingConfig: { min_delay_seconds: 2, max_delay_seconds: 4 }
                                });

                                if (optoutCfg.send_farewell_material && optoutCfg.farewell_material) {
                                    await delay(1500);
                                    await campaignOptoutService.sendCampaignMaterialItem({
                                        sessionId: msgSession,
                                        companyId,
                                        to: targetJid,
                                        material: optoutCfg.farewell_material,
                                        origin: 'ai'
                                    }).catch(() => {});
                                }
                                continue;
                            }

                            // Modo `resume`: reidrata turnos recentes no Redis apenas se ainda vazio (evita duplicação)
                            const existingTurns = await aiStateStore.getRecentTurns(companyId, targetJid).catch(() => []);
                            if (!existingTurns || existingTurns.length === 0) {
                                for (const m of (cls.messages || []).slice(-8, -1)) {
                                    const txt = String(m.content || '').trim();
                                    if (txt) {
                                        await aiStateStore.appendSessionTurn(companyId, targetJid, m.from_me ? 'model' : 'user', txt).catch(() => {});
                                    }
                                }
                            }

                            await internalProcessAI({
                                id: cls.lastLeadMsg?.whatsapp_id || cls.lastLeadMsg?.id || `reanalyze_${Date.now()}_${i}`,
                                company_id: companyId,
                                session_id: msgSession,
                                remote_jid: targetJid,
                                content: cls.lastLeadMsg?.content || '',
                                message_type: cls.lastLeadMsg?.message_type || 'text',
                                push_name: info.name,
                                lead_id: info.leadId,
                                is_reanalyze: true,
                                created_at: cls.lastLeadMsg?.created_at || new Date().toISOString()
                            });
                        } catch (err) {
                            Logger.warn('reanalyze', `Falha ao retomar conversa de ${info.phone}`, { error: err?.message });
                        }
                    }
                    console.log(`✅ [REANALYZE] Retomada concluída para ${queueSnapshot.length} conversa(s) da campanha "${campaign.name}".`);
                } finally {
                    await releaseReanalyzeLock(campaign.id);
                }
            });
        }
    }

    return {
        campaignId: campaign.id,
        campaignName: campaign.name,
        campaignStopped: isStopped,
        totalLeads: leadMap.size,
        analyzedWithReplies: preClassified.size,
        interested,
        needsReply,
        refused,
        polite,
        noReplyCount,
        scheduledResumes: resumeQueue.filter(q => q.mode === 'resume').length,
        scheduledFarewells: resumeQueue.filter(q => q.mode === 'farewell').length
    };
};
