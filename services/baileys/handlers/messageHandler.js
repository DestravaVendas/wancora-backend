import { getContentType, normalizeJid, unwrapMessage, getBody, extractInteractiveReply } from '../../../utils/wppParsers.js';
import { getAggregateVotesInPollMessage } from 'baileys';
import { createClient } from '@supabase/supabase-js';
import { Logger } from '../../../utils/logger.js';
import { enqueueAIAfterDebounce } from '../../scheduler/aiQueue.js';
import { aiStateStore } from '../../ai/aiStateStore.js';
import { enqueueMirrorTask } from '../../crm/dbMirrorQueue.js';
import { resumeWaitingFlowOnMessage, matchAndTriggerKeywordFlows } from '../../flow/flowExecutionEngine.js';
import { handleOrchestratorWhatsAppCommand } from '../../flow/orchestratorService.js';
import getRedisClient from '../../redisClient.js';
import { identityResolver } from '../pipelines/identityPipeline.js';
import { mediaPipeline } from '../pipelines/mediaPipeline.js';
import { leadTracker } from '../../tracking/leadTracker.js';


const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// 🛡️ DEDUPLICAÇÃO DE MENSAGENS (ANTI-DUPLO-PROCESSAMENTO ATÔMICO)
const processedMessages = new Set();
const MAX_PROCESSED_MEM = 5000;
const deduplicateMessage = async (msgId, companyId) => {
    const redis = getRedisClient();
    const key = `msg_proc:${companyId}:${msgId}`;
    
    if (redis && redis.status === 'ready') {
        try {
            // SET NX EX atômico: elimina TOCTOU entre mensagens simultâneas
            const acquired = await redis.set(key, '1', 'EX', 300, 'NX');
            return acquired !== 'OK';
        } catch {
            // Fallback seguro em memória se Redis oscilar
        }
    }

    if (processedMessages.has(key)) return true;
    if (processedMessages.size >= MAX_PROCESSED_MEM) {
        const oldest = processedMessages.values().next().value;
        if (oldest) processedMessages.delete(oldest);
    }
    processedMessages.add(key);
    const t = setTimeout(() => processedMessages.delete(key), 300000);
    if (typeof t.unref === 'function') t.unref();
    return false;
};

// --- 1. HANDLE NEW MESSAGE (UPSERT) ---
export const handleMessage = async (msg, sock, companyId, sessionId, isRealtime = true, forcedName = null, options = {}) => {
    try {
        const { downloadMedia = true, fetchProfilePic = false, createLead = false } = options;

        if (!msg.message) return;
        if (msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid.includes('@newsletter')) return;

        const unwrapped = unwrapMessage(msg);
        const msgId = unwrapped.key.id;

        // 🛡️ DEDUPLICAÇÃO: Evita que a mesma mensagem dispare IA ou Webhook duas vezes
        if (isRealtime && !unwrapped.key.fromMe) {
            const isDuplicate = await deduplicateMessage(msgId, companyId);
            if (isDuplicate) return;
        }

        let jid = normalizeJid(unwrapped.key.remoteJid);
        
        // [REFINE] Block Official WhatsApp Messages
        if (jid === '0@s.whatsapp.net') return;

        const type = getContentType(unwrapped.message);
        
        // Ignora tipos que são eventos e não mensagens visuais
        if (!type || 
            type === 'protocolMessage' || 
            type === 'senderKeyDistributionMessage' || 
            type === 'messageContextInfo' ||
            type === 'reactionMessage' ||  
            type === 'pollUpdateMessage'   
        ) {
            return;
        }

        const isGroup = jid.includes('@g.us');
        let participantJid = isGroup && unwrapped.key.participant ? normalizeJid(unwrapped.key.participant) : null;
        
        // 🗺️ [BAILEYS v7 NATIVO] Aproveita remoteJidAlt / participantAlt (PN real em 0ms quando chega @lid)
        // Usa registerMapping para invalidar eventual cache negativo ('null_str') e gravar via link_identities.
        const remoteJidAlt = unwrapped.key.remoteJidAlt ? normalizeJid(unwrapped.key.remoteJidAlt) : null;
        if (!isGroup && jid.includes('@lid') && remoteJidAlt?.includes('@s.whatsapp.net')) {
            const rawLid = jid;
            jid = remoteJidAlt;
            identityResolver.registerMapping(rawLid, remoteJidAlt, companyId).catch(() => {});
        }
        const participantAlt = unwrapped.key.participantAlt ? normalizeJid(unwrapped.key.participantAlt) : null;
        if (isGroup && participantJid?.includes('@lid') && participantAlt?.includes('@s.whatsapp.net')) {
            const rawPartLid = participantJid;
            participantJid = participantAlt;
            identityResolver.registerMapping(rawPartLid, participantAlt, companyId).catch(() => {});
        }
        
        const fromMe = unwrapped.key.fromMe;
        const pushName = forcedName || unwrapped.pushName;
        
        const body = getBody(unwrapped.message);
        const isMedia = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'].includes(type);
        
        // Permite sticker passar mesmo sem body
        if (!body && !isMedia && type !== 'stickerMessage') return;

        // =================================================================
        // LID RESOLVER — PIPELINE CACHEADA (Baileys v7 + Redis/RAM + DB)
        // =================================================================
        jid = await identityResolver.resolveIdentity(jid, companyId, sock);
        if (isGroup && participantJid?.includes('@lid')) {
            participantJid = await identityResolver.resolveIdentity(participantJid, companyId, sock);
        }

        // Montagem do payload base da mensagem (sem tocar no Supabase ainda!)
        let normalizedType = type?.replace('Message', '') || 'unknown';
        let normalizedContent = body;

        if (type === 'pollCreationMessage' || type === 'pollCreationMessageV3' || type === 'pollCreationMessageV2') {
            const poll = unwrapped.message[type];
            const rawSecret = unwrapped.message?.messageContextInfo?.messageSecret || poll?.contextInfo?.messageSecret;
            const messageSecret = rawSecret ? Buffer.from(rawSecret).toString('base64') : undefined;
            normalizedType = 'poll';
            normalizedContent = JSON.stringify({
                name: poll?.name || 'Enquete',
                options: (poll?.options || []).map(o => o.optionName),
                selectableOptionsCount: poll?.selectableOptionsCount || 1,
                ...(messageSecret ? { messageSecret } : {})
            });
        } else if (type === 'locationMessage' || type === 'liveLocationMessage') {
            const loc = unwrapped.message[type];
            normalizedType = 'location';
            normalizedContent = JSON.stringify({ latitude: loc.degreesLatitude, longitude: loc.degreesLongitude });
        } else if (type === 'contactMessage') {
            const contact = unwrapped.message[type];
            normalizedType = 'contact';
            normalizedContent = JSON.stringify({ displayName: contact.displayName, vcard: contact.vcard });
        }

        const rawTs = unwrapped.messageTimestamp;
        const tsSeconds = typeof rawTs === 'number'
            ? rawTs
            : (rawTs && typeof rawTs === 'object'
                ? Number(typeof rawTs.toNumber === 'function' ? rawTs.toNumber() : (rawTs.low ?? Math.floor(Date.now() / 1000)))
                : (Number(rawTs) || Math.floor(Date.now() / 1000)));
        const validCreatedAt = Number.isFinite(tsSeconds) && tsSeconds > 0
            ? new Date(tsSeconds * 1000)
            : new Date();

        const baseMessageData = {
            company_id: companyId,
            session_id: sessionId,
            remote_jid: jid,
            whatsapp_id: msgId,
            from_me: fromMe,
            content: normalizedContent,
            message_type: normalizedType,
            media_url: null,
            status: fromMe ? 'sent' : 'delivered',
            created_at: validCreatedAt,
            participant: participantJid,
            lead_id: null,
            ai_processed: fromMe ? true : false
        };

        // =================================================================
        // 🎯 RASTREAMENTO O(1) EM RAM (LEAD TRACKER + TRACKING CODE)
        // Para mensagens recebidas (cliente), registra imediatamente com tracking_code.
        // Para fromMe, só registra como human_phone após confirmar que não é eco da IA/Campanha.
        // =================================================================
        let trackingCode = null;
        if (isRealtime && !isGroup && !fromMe) {
            const tracked = leadTracker.recordMessage(companyId, {
                remote_jid: jid,
                jid: !jid.includes('@lid') ? jid : null,
                lid: jid.includes('@lid') ? jid : null,
                phone: !jid.includes('@lid') ? jid.split('@')[0].replace(/\D/g, '') : null,
                push_name: pushName || null,
                session_id: sessionId,
                whatsapp_id: msgId,
                direction: 'in',
                origin: 'client',
                content: normalizedContent,
                message_type: normalizedType,
                timestamp: baseMessageData.created_at
            });
            trackingCode = tracked?.trackingCode || null;
        }

        // =================================================================
        // 🚀 PISTA 1 (HOT PATH DA IA — EXECUÇÃO DIRETA AO VIVO NO BAILEYS)
        // =================================================================
        let pauseLeadInDb = false;

        if (isRealtime && !isGroup) {
            if (fromMe) {
                // Verifica no RAM/Redis se esta mensagem foi enviada pela IA/Automações (Anti-Eco)
                const sentByAi = await aiStateStore.isAiSent(sessionId, msgId);
                if (!sentByAi) {
                    leadTracker.recordMessage(companyId, {
                        remote_jid: jid,
                        jid: !jid.includes('@lid') ? jid : null,
                        lid: jid.includes('@lid') ? jid : null,
                        phone: !jid.includes('@lid') ? jid.split('@')[0].replace(/\D/g, '') : null,
                        session_id: sessionId,
                        whatsapp_id: msgId,
                        direction: 'out',
                        origin: 'human_phone',
                        content: normalizedContent,
                        message_type: normalizedType,
                        timestamp: baseMessageData.created_at
                    });
                    // Intervenção humana real pelo celular! Pausa a IA imediatamente
                    await aiStateStore.pauseAI(companyId, jid, 'human_phone');
                    await aiStateStore.appendSessionTurn(
                        companyId,
                        jid,
                        'model',
                        `[Atendente Humano]: ${normalizedContent || `[${normalizedType}]`}`
                    );
                    pauseLeadInDb = true;
                    console.log(`[INFO] [PISTA 1] Humano respondeu pelo celular para ${jid}. IA pausada.`);
                }
            } else {
                // 🧠 [IA ORQUESTRADORA — WHITELIST DE GESTORES] Comandos gerenciais pelo WhatsApp do responsável
                const orchRes = await handleOrchestratorWhatsAppCommand({
                    companyId,
                    sessionId,
                    remoteJid: jid,
                    text: normalizedContent
                }).catch(() => ({ handled: false }));

                if (orchRes?.handled) {
                    baseMessageData.ai_processed = true;
                } else {
                    // ⚡ [FLOW ENGINE O(1)] Se o contato está aguardando resposta num fluxo de campanha, acorda o fluxo!
                    const interactiveReply = extractInteractiveReply(unwrapped.message);
                    const flowResume = await resumeWaitingFlowOnMessage({
                        companyId,
                        remoteJid: jid,
                        text: normalizedContent,
                        interactiveReply,
                        messageId: msgId
                    }).catch(() => ({ handled: false, delegateToAi: false }));

                    if (flowResume?.handled && !flowResume?.delegateToAi) {
                        baseMessageData.ai_processed = true;
                    } else {
                        // ⚡ [FLOW KEYWORD TRIGGER O(1)] Verifica se a mensagem dispara algum fluxo ativo por palavra-chave
                        const kwFlow = await matchAndTriggerKeywordFlows({
                            companyId,
                            remoteJid: jid,
                            text: normalizedContent,
                            pushName
                        }).catch(() => ({ triggered: false }));

                        if (kwFlow?.triggered) {
                            baseMessageData.ai_processed = true;
                        } else {
                            // Mensagem recebida de cliente: checa blacklist, trava de pausa e modo de escuta (todos O(1) no Redis)
                            const [ignored, pauseState, companyAICfg] = await Promise.all([
                                aiStateStore.isContactIgnored(companyId, jid),
                                aiStateStore.isAIPaused(companyId, jid),
                                aiStateStore.getCompanyAIConfig(companyId)
                            ]);

                            let blockedByWhitelist = false;
                            const listeningMode = companyAICfg?.aiConfig?.listening_mode || 'open';

                            // Extrai texto citado (quotedMessage) para correspondência exata no LeadTracker quando chegar como @lid
                            const rawQuotedMsg = unwrapped.message?.[type]?.contextInfo?.quotedMessage || null;
                            const quotedContent = rawQuotedMsg ? getBody(rawQuotedMsg) : null;

                            if (!ignored && !pauseState.paused && listeningMode === 'whitelist_only') {
                                const authPass = await aiStateStore.getLeadAuthorization(companyId, jid).catch(() => null);
                                let isAuthorized = Boolean(authPass?.authorized);
                                if (!isAuthorized) {
                                    // Fallback O(1) LeadTracker: garante liberação mesmo com Redis offline ou @lid
                                    let tracked = await leadTracker.resolveFast(companyId, {
                                        jid: !jid.includes('@lid') ? jid : null,
                                        lid: jid.includes('@lid') ? jid : null,
                                        phone: !jid.includes('@lid') ? jid.split('@')[0].replace(/\D/g, '') : null,
                                        trackingCode
                                    });
                                    if (!tracked && jid.includes('@lid')) {
                                        tracked = await leadTracker.resolveByMessageOrProfile(companyId, {
                                            lid: jid,
                                            pushName: pushName || null,
                                            quotedText: quotedContent || null,
                                            messageText: normalizedContent || null,
                                            sessionId
                                        }).catch(() => null);
                                    }
                                    if ((tracked?.campaign_id || tracked?.agent_id) && tracked?.ai_authorized !== false) {
                                        isAuthorized = true;
                                    }
                                }
                                if (!isAuthorized) {
                                    blockedByWhitelist = true;
                                    console.log(`[INFO] [PISTA 1 - WHITELIST] Contato ${jid} sem passe ativo. IA silenciosa.`);
                                }
                            }

                            if (ignored || pauseState.paused || blockedByWhitelist) {
                                baseMessageData.ai_processed = true; // Evita Recovery Watchdog tentar reprocessar
                            } else {
                                // Se for áudio/PTT, inicia transcrição direta RAM -> Redis em paralelo (zero Storage/DB)
                                if (type === 'audioMessage' || type === 'pttMessage') {
                                    mediaPipeline.transcribeAudioDirectToRedis(msgId, unwrapped, companyId, sock).catch(() => {});
                                }

                                // Dispara imediatamente direto no runtime ao vivo do Baileys (com tracking_code + quoted_content)
                                enqueueAIAfterDebounce({
                                    ...baseMessageData,
                                    push_name: pushName || null,
                                    tracking_code: trackingCode,
                                    quoted_content: quotedContent || null
                                });
                            }
                        }
                    }
                }
            }
        }

        // =================================================================
        // 🪞 PISTA 2 (ESPELHO VISUAL PASSIVO — ASSÍNCRONO PARA O FRONTEND)
        // Salva 100% das mensagens do WhatsApp (celular, site, IA, recebidas)
        // sem jamais atrasar ou interferir na Pista 1.
        // =================================================================
        enqueueMirrorTask({
            msgId,
            unwrapped,
            type,
            isMedia,
            isGroup,
            isRealtime,
            fromMe,
            jid,
            participantJid,
            pushName,
            companyId,
            sessionId,
            baseMessageData,
            options,
            pauseLeadInDb
        });

    } catch (e) {
        Logger.error('baileys', `[HANDLER] Erro ao processar msg ${msg.key?.id}`, { error: e.message }, companyId);
    }
};

const STATUS_RANK = { sending: 0, sent: 1, delivered: 2, read: 3, played: 4 };
const BAILEYS_STATUS_MAP = {
    2: 'sent',      // SERVER_ACK
    3: 'delivered', // DELIVERY_ACK (2 tracinhos cinza)
    4: 'read',      // READ (2 tracinhos azuis)
    5: 'played'     // PLAYED (áudio reproduzido azul)
};

export const handleMessageUpdate = async (updates, companyId) => {
    for (const update of updates) {
        // 1. Atualização de Status (Entregue / Visualizado / Reproduzido) — Chats 1-a-1 no Baileys v7
        const numStatus = update?.update?.status;
        const msgId = update?.key?.id;
        if (msgId && typeof numStatus === 'number' && BAILEYS_STATUS_MAP[numStatus]) {
            const nextStatus = BAILEYS_STATUS_MAP[numStatus];
            try {
                const { data: current } = await supabase
                    .from('messages')
                    .select('id, status')
                    .eq('whatsapp_id', msgId)
                    .eq('company_id', companyId)
                    .maybeSingle();

                if (current && (STATUS_RANK[nextStatus] || 0) > (STATUS_RANK[current.status] || 0)) {
                    const updateData = { status: nextStatus };
                    if (nextStatus === 'delivered') updateData.delivered_at = new Date();
                    else if (nextStatus === 'read' || nextStatus === 'played') updateData.read_at = new Date();

                    await supabase
                        .from('messages')
                        .update(updateData)
                        .eq('id', current.id);
                }
            } catch (e) {
                console.error("Erro ao atualizar status da mensagem:", e.message);
            }
        }

        // 2. Atualização de Votos de Enquete (pollUpdates — Baileys v7 entrega em update.update.pollUpdates)
        const pollUpdatesList = update?.update?.pollUpdates || update?.pollUpdates;
        if (Array.isArray(pollUpdatesList) && pollUpdatesList.length > 0) {
            for (const pollUpdate of pollUpdatesList) {
                const pollMsgId = pollUpdate?.pollCreationMessageKey?.id || update?.key?.id;
                if (!pollMsgId) continue;
                const vote = pollUpdate.vote;
                const rawVoter = pollUpdate?.pollUpdateMessageKey?.participant || pollUpdate?.pollUpdateMessageKey?.remoteJid || update?.key?.participant || update?.key?.remoteJid;
                let voterJid = normalizeJid(rawVoter);
                if (voterJid && voterJid.includes('@lid')) {
                    try {
                        const resolved = await identityResolver.resolveIdentity(voterJid, companyId);
                        if (resolved && !resolved.includes('@lid')) voterJid = resolved;
                    } catch {}
                }
                
                const { data: originalMsg } = await supabase.from('messages')
                    .select('poll_votes, content')
                    .eq('whatsapp_id', pollMsgId)
                    .eq('company_id', companyId)
                    .maybeSingle();

                if (originalMsg) {
                    try {
                        // [NATIVO] Usa a função oficial do Baileys para agregar votos de forma segura e compatível
                        const pollCreation = typeof originalMsg.content === 'string' ? JSON.parse(originalMsg.content) : originalMsg.content;
                        
                        // Reconstrói a mensagem de criação para a função de agregação
                        const pollCreationMessage = {
                            pollCreationMessage: {
                                name: pollCreation.name,
                                options: (pollCreation.options || []).map(o => ({ optionName: typeof o === 'string' ? o : (o.optionName || String(o)) })),
                                selectableOptionsCount: pollCreation.selectableOptionsCount
                            }
                        };

                        const aggregatedVotes = getAggregateVotesInPollMessage({
                            message: pollCreationMessage,
                            pollUpdates: pollUpdatesList,
                        });

                        // Converte agregação do Baileys para o schema padronizado do Frontend (PollBubble.tsx):
                        // [{ voterJid, ts, selectedOptions: string[] }] preservando votos anteriores
                        const existingVotes = Array.isArray(originalMsg.poll_votes)
                            ? originalMsg.poll_votes.filter(v => v && typeof v.voterJid === 'string')
                            : [];
                        const votesByVoter = new Map(existingVotes.map(v => [v.voterJid, v]));

                        const updatedByVoter = new Map();
                        for (const agg of aggregatedVotes || []) {
                            for (const voter of agg.voters || []) {
                                let normVoter = normalizeJid(voter);
                                if (!normVoter) continue;
                                if (normVoter.includes('@lid')) {
                                    try {
                                        const resolved = await identityResolver.resolveIdentity(normVoter, companyId);
                                        if (resolved && !resolved.includes('@lid')) normVoter = resolved;
                                    } catch {}
                                }
                                const list = updatedByVoter.get(normVoter) || [];
                                if (!list.includes(agg.name)) list.push(agg.name);
                                updatedByVoter.set(normVoter, list);
                            }
                        }

                        if (updatedByVoter.size > 0) {
                            for (const [vJid, selectedOptions] of updatedByVoter.entries()) {
                                votesByVoter.set(vJid, { voterJid: vJid, ts: Date.now(), selectedOptions });
                            }
                        } else if (voterJid && Array.isArray(vote?.selectedOptions)) {
                            votesByVoter.set(voterJid, { voterJid, ts: Date.now(), selectedOptions: vote.selectedOptions });
                        }

                        await supabase.from('messages')
                            .update({ poll_votes: Array.from(votesByVoter.values()) })
                            .eq('whatsapp_id', pollMsgId)
                            .eq('company_id', companyId);
                    } catch (e) {
                        console.error("Erro ao atualizar enquete (Nativo):", e);
                    }
                }
            }
        }
    }
};

const RECEIPT_STATUS_RANK = { sending: 0, sent: 1, delivered: 2, read: 3, played: 4 };

export const handleReceiptUpdate = async (events, companyId) => {
    for (const event of events) {
        try {
            const { key, receipt } = event || {};
            if (!key?.id || !receipt) continue;
            
            let statusStr = null;
            if (receipt.playedTimestamp) statusStr = 'played';
            else if (receipt.readTimestamp) statusStr = 'read';
            else if (receipt.receiptTimestamp) statusStr = 'delivered';
            else if (event.type === 'read' || event.type === 'read-self') statusStr = 'read';
            else if (event.type === 'delivery') statusStr = 'delivered';
            else continue;

            // Progressão monotônica: nunca regride read -> delivered
            const { data: current } = await supabase.from('messages')
                .select('status')
                .eq('whatsapp_id', key.id)
                .eq('company_id', companyId)
                .maybeSingle();

            const currentRank = RECEIPT_STATUS_RANK[current?.status] ?? -1;
            const nextRank = RECEIPT_STATUS_RANK[statusStr] ?? 0;
            if (nextRank <= currentRank) continue;

            const updateData = { status: statusStr };
            if (statusStr === 'read' || statusStr === 'played') updateData.read_at = new Date();
            else if (statusStr === 'delivered') updateData.delivered_at = new Date();

            await supabase.from('messages')
                .update(updateData)
                .eq('whatsapp_id', key.id)
                .eq('company_id', companyId);
        } catch (e) {
            console.error("Erro handleReceiptUpdate:", e?.message || e);
        }
    }
};

export const handleReaction = async (reactions, sock, companyId) => {
    for (const reaction of reactions) {
        const { key, reaction: r } = reaction || {};
        const msgId = key?.id;
        // Autor real da reação vem em r.key (não na key da mensagem alvo!)
        const rawActor = r?.key?.fromMe
            ? sock?.user?.id
            : (r?.key?.participant || r?.key?.remoteJid || key?.participant || key?.remoteJid);
        let actor = normalizeJid(rawActor);
        if (actor && actor.includes('@lid')) {
            try {
                const resolved = await identityResolver.resolveIdentity(actor, companyId);
                if (resolved && !resolved.includes('@lid')) actor = resolved;
            } catch {}
        }
        const emoji = r?.text; 

        if (!msgId || !companyId || !actor) continue;

        try {
            const { data: msg } = await supabase.from('messages')
                .select('id, reactions')
                .eq('whatsapp_id', msgId)
                .eq('company_id', companyId)
                .maybeSingle();

            if (msg) {
                let currentReactions = Array.isArray(msg.reactions) ? msg.reactions : [];
                
                currentReactions = currentReactions.filter(rx => rx.actor !== actor);
                
                if (emoji && emoji !== "") {
                    currentReactions.push({ text: emoji, actor: actor, ts: Date.now() });
                }
                
                await supabase.from('messages')
                    .update({ reactions: currentReactions })
                    .eq('id', msg.id);
            }
        } catch (e) {
            console.error("Erro reaction:", e);
        }
    }
};
