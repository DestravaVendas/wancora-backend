import { sessions, cacheSentMessage } from './connection.js';
import { delay, generateWAMessageFromContent, prepareWAMessageMedia, proto } from 'baileys';
import { Sticker, StickerTypes } from 'wa-sticker-formatter';
import { normalizeJid } from '../../utils/wppParsers.js';
import { assertSafeExternalUrl } from '../../utils/urlGuard.js';
import { convertAudioToOpus } from '../../utils/audioConverter.js';
import { transcribeAudio } from '../../services/ai/transcriber.js';
import { getFileBuffer } from '../../services/google/driveService.js';
import { aiStateStore } from '../ai/aiStateStore.js';
import { leadTracker } from '../tracking/leadTracker.js';
import getRedisClient from '../redisClient.js';
import { createClient } from "@supabase/supabase-js";
import crypto from 'crypto';
import sharp from 'sharp';
import axios from 'axios';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const randomDelay = (min, max) => Math.floor(Math.random() * (max - min + 1) + min);

// 🛡️ [ANTI-BAN] Fila de Saída Global por Sessão
// Garante que uma sessão nunca envie duas mensagens simultaneamente, mesmo vindo de fontes diferentes (IA, Agenda, Manual).
const sendLocks = new Map();

/**
 * 🛡️ [ESTABILIDADE] Executa uma função garantindo que a sessão esteja travada.
 * Evita erros de "Bad MAC" e conflitos de estado no socket.
 */
export const executeLocked = async (sessionId, task) => {
    if (!sendLocks.has(sessionId)) {
        sendLocks.set(sessionId, Promise.resolve());
    }

    const currentLock = sendLocks.get(sessionId);
    let promiseToStore;

    const nextTask = currentLock.then(async () => {
        try {
            return await task();
        } catch (e) {
            console.error(`❌ [SENDER] Erro em tarefa travada (${sessionId}):`, e.message);
            throw e;
        } finally {
            // Executa no final da fila da microtask
            process.nextTick(() => {
                if (sendLocks.get(sessionId) === promiseToStore) {
                    sendLocks.delete(sessionId);
                }
            });
        }
    });

    promiseToStore = nextTask.catch(() => {});
    sendLocks.set(sessionId, promiseToStore);
    return nextTask;
};

// 🛡️ NOVO: Função para forçar a visualização (visto azul) antes de responder
export const markMessageAsRead = async (sessionId, jid, messageId) => {
    return executeLocked(sessionId, async () => {
        const session = sessions.get(sessionId);
        if (!session || !session.sock) return;
        try {
            await session.sock.readMessages([{ remoteJid: jid, id: messageId }]);
        } catch (e) {
            console.error("[SENDER] Erro ao marcar como lido:", e.message);
        }
    });
};

// 🛡️ NOVO: Função para marcar áudio como executado (Microfone Azul)
export const markMessageAsPlayed = async (sessionId, jid, messageId) => {
    return executeLocked(sessionId, async () => {
        const session = sessions.get(sessionId);
        if (!session || !session.sock?.sendReceipt) return;
        try {
            await session.sock.sendReceipt(jid, undefined, [messageId], 'played');
        } catch (e) {
            console.warn("[SENDER] Erro ao marcar como played (Seguro ignorar):", e.message);
        }
    });
};

// 🛡️ NOVO: Enviar reação a uma mensagem específica
export const sendReaction = async (sessionId, jid, messageId, emoji) => {
    return executeLocked(sessionId, async () => {
        const session = sessions.get(sessionId);
        if (!session || !session.sock) return;
        try {
            await session.sock.sendMessage(jid, {
                react: { text: emoji, key: { remoteJid: jid, fromMe: false, id: messageId } }
            });
        } catch (e) {
            console.error("[SENDER] Erro ao enviar a reação:", e.message);
        }
    });
};

// Helper para converter imagem em Sticker WebP (512x512) com Metadados EXIF
const convertToSticker = async (url) => {
    assertSafeExternalUrl(url);
    const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 10000 });
    const buffer = Buffer.from(response.data);

    // [NATIVO] Usa wa-sticker-formatter para injetar metadados da Wancora
    const sticker = new Sticker(buffer, {
        pack: 'Wancora CRM',
        author: 'Wancora Team',
        type: StickerTypes.FULL,
        categories: ['🤩', '🎉'],
        id: 'wancora-sticker',
        quality: 70,
        background: { r: 0, g: 0, b: 0, alpha: 0 }
    });

    return await sticker.toBuffer();
};

// Helper para gerar Thumbnail JPEG (Pequena) para Rich Link
const generateThumbnail = async (url) => {
    try {
        assertSafeExternalUrl(url);
        // Timeout de 5s para não travar o envio se a imagem for pesada ou lenta
        const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 5000 });
        const buffer = Buffer.from(response.data);
        
        // WhatsApp exige thumbnail pequena e leve (< 10KB idealmente)
        return await sharp(buffer)
            .resize(300, 157, { fit: 'cover' }) // Proporção aproximada de link preview
            .jpeg({ quality: 60 })
            .toBuffer();
    } catch (e) {
        console.error("[SENDER] Falha ao gerar thumbnail (ignorando):", e.message);
        return null;
    }
};

export const sendMessage = async ({
    sessionId,
    to,
    type = 'text',
    content,
    url,
    caption,
    fileName,
    mimetype,
    ptt = false,
    poll,
    location,
    contact,
    product,
    card,
    driveFileId,
    companyId,
    timingConfig, // [NOVO] Configuração de tempo { min_delay, max_delay, override_typing_time }
    origin = 'system', // 'ai' | 'human_web' | 'campaign' | 'agenda' | 'system'
    // Arsenal Baileys v7 (Etapa 1 — Flow Campaigns)
    viewOnce = false,
    quoted = null,
    mentions = null,
    buttons = null,
    list = null,
    carousel = null,
    album = null,
    reaction = null,
    headerTitle = null,
    footer = null,
    fallbackMode = 'auto', // 'auto' | 'poll' | 'text' | 'none'
    simulateRecordingSeconds = null
}, retryCount = 0) => {
    
    const session = sessions.get(sessionId);

    // 🛡️ [AGUARDA CONEXÃO] Se o socket caiu (Erro 515), a IA não morre. Ela espera até 15s.
    if (!session || !session.sock || !session.sock.ws || !session.sock.ws.isOpen) {
        if (retryCount < 5) {
            console.log(`⏳ [SENDER] Socket indisponível para ${sessionId}. Aguardando reconexão... (Tentativa ${retryCount + 1}/5)`);
            await new Promise(r => setTimeout(r, 3000));
            // Tenta novamente preservando todos os parâmetros
            return sendMessage({ 
                sessionId, to, type, content, url, caption, fileName, mimetype, 
                ptt, poll, location, contact, product, card, driveFileId, companyId, timingConfig, origin,
                viewOnce, quoted, mentions, buttons, list, carousel, album, reaction, headerTitle, footer, fallbackMode, simulateRecordingSeconds
            }, retryCount + 1);
        }
        throw new Error("Conexão com WhatsApp perdida ou fechada durante o processo de envio.");
    }

    return executeLocked(sessionId, async () => {
        // Re-valida a sessão após ganhar o Lock (pode ter caído enquanto esperava na fila)
        const currentSession = sessions.get(sessionId);
        if (!currentSession || !currentSession.sock) throw new Error(`Sessão ${sessionId} não encontrada após lock.`);

        const sock = currentSession.sock;
        let jid = normalizeJid(to);

        try {
            // [ANTI-BAN] Verifica se a conexão ainda está ativa antes de simular comportamento
            if (!sock || !sock.user) {
                throw new Error("Conexão com WhatsApp perdida durante o processo de envio.");
            }

            // [FIX BRASIL] Validação de existência para corrigir 9º dígito (com cache Redis 24h para evitar flood na Meta)
            if (jid.startsWith('55') && jid.includes('@s.whatsapp.net')) {
                try {
                    const redis = getRedisClient();
                    const cacheKey = `wa:onwhatsapp:${jid}`;
                    let cachedJid = (redis && redis.status === 'ready') ? await redis.get(cacheKey) : null;
                    if (cachedJid) {
                        jid = cachedJid;
                    } else {
                        const [result] = await sock.onWhatsApp(jid);
                        if (result && result.exists && result.jid) {
                            jid = result.jid;
                            if (redis && redis.status === 'ready') {
                                await redis.set(cacheKey, jid, 'EX', 86400);
                            }
                        }
                    }
                } catch (e) {}
            }

            // [NOVO] Lógica de Drive Streaming
            if (driveFileId && companyId) {
                console.log(`☁️ [SENDER] Buscando arquivo do Drive: ${driveFileId}`);
                try {
                    let realGoogleId = driveFileId;
                    if (driveFileId.length === 36) { 
                         const { data: fileData } = await supabase
                             .from('drive_cache')
                             .select('google_id')
                             .eq('id', driveFileId)
                             .eq('company_id', companyId)
                             .single();
                         if (fileData) realGoogleId = fileData.google_id;
                    }

                    const driveData = await getFileBuffer(companyId, realGoogleId);
                    
                    if (driveData.isLargeFile) {
                        type = 'text';
                        content = `📁 *Arquivo Grande (${Math.round(driveData.size / 1024 / 1024)}MB)*\n\nO arquivo solicitada é muito grande para enviar por aqui. Acesse pelo link:\n${driveData.link}`;
                    } else {
                        const mime = driveData.mimeType;
                        fileName = driveData.fileName;
                        mimetype = mime;
                        
                        if (mime.startsWith('image/')) {
                            type = 'image';
                            url = driveData.buffer; 
                        } else if (mime.startsWith('video/')) {
                            type = 'video';
                            url = driveData.buffer;
                        } else if (mime.startsWith('audio/')) {
                            type = 'audio';
                            url = driveData.buffer;
                            ptt = false; 
                        } else {
                            type = 'document';
                            url = driveData.buffer;
                        }
                    }
                } catch (driveErr) {
                    console.error("❌ [SENDER] Falha ao baixar do Drive:", driveErr);
                    const errMsgId = `3EB0${crypto.randomBytes(10).toString('hex').toUpperCase()}`;
                    if (origin !== 'human_web') {
                        await aiStateStore.markAiSent(sessionId, errMsgId, origin);
                    }
                    await sock.sendMessage(jid, { text: "⚠️ Desculpe, não consegui baixar o arquivo solicitado do Drive." }, { messageId: errMsgId });
                    return;
                }
            }

            // --- CÁLCULO DE DELAY ANTI-BAN (MARGENS HUMANAS REAIS) ---
            // Envio humano direto pela tela do Wancora CRM (origin === 'human_web') é imediato:
            // o atendente já digitou no teclado e não pode ficar preso 15-45s (evita também timeout no proxy do Netlify).
            if (origin !== 'human_web' && !timingConfig?.skip_presence) {
                const minDelay = timingConfig?.min_delay_seconds
                    ? timingConfig.min_delay_seconds * 1000
                    : 15000; // Padrão mínimo: 15s entre envios
                const maxDelay = timingConfig?.max_delay_seconds
                    ? timingConfig.max_delay_seconds * 1000
                    : 45000; // Padrão máximo: 45s (simula leitura + resposta humana)

                // Garante que max >= min
                const safeMin = Math.max(minDelay, 5000);  // Hard floor: nunca < 5s
                const safeMax = Math.max(maxDelay, safeMin);

                // 1. Pausa pré-presença: simula o tempo de "ler a mensagem antes de responder"
                const prePresenceDelay = randomDelay(
                    Math.floor(safeMin * 0.35),  // ~35% do min (ex: 5.25s a 15s)
                    Math.floor(safeMin * 0.60)   // ~60% do min
                );
                await delay(prePresenceDelay);

                // 2. Sinaliza presença (typing ou recording)
                const isVoiceNote = (type === 'audio' && ptt) || type === 'ptt_live';
                const presenceType = isVoiceNote ? 'recording' : 'composing';
                if (type !== 'reaction') {
                    await sock.sendPresenceUpdate(presenceType, jid);
                }

                // 3. Duração da presença (productionTime) — escala pelo conteúdo
                let productionTime;

                if (type === 'reaction') {
                    productionTime = randomDelay(800, 2000);
                } else if (isVoiceNote && simulateRecordingSeconds && Number(simulateRecordingSeconds) > 0) {
                    productionTime = Math.min(Number(simulateRecordingSeconds) * 1000, 45000);
                } else if (timingConfig?.override_typing_time) {
                    // IA/Sentinel comanda o tempo exato — respeitar sempre
                    productionTime = timingConfig.override_typing_time;

                } else if (type === 'text' && content) {
                    // Escala pelo tamanho real do texto + fator humano de 50ms/char
                    const charTime = content.length * 50;
                    if (content.length <= 80) {
                        productionTime = randomDelay(4000, Math.min(charTime + 4000, 15000));
                    } else if (content.length <= 200) {
                        productionTime = randomDelay(15000, Math.min(charTime + 8000, 30000));
                    } else {
                        productionTime = randomDelay(30000, safeMax);
                    }

                } else if (type === 'audio' || type === 'ptt_live' || ptt) {
                    productionTime = randomDelay(8000, 20000);

                } else if (type === 'sticker') {
                    productionTime = randomDelay(3000, 7000);

                } else if (type === 'card') {
                    productionTime = randomDelay(5000, 12000);

                } else if (driveFileId) {
                    productionTime = randomDelay(8000, 20000);

                } else {
                    productionTime = randomDelay(safeMin, safeMax);
                }

                await delay(productionTime);
                await sock.sendPresenceUpdate('paused', jid);
            }

            let sentMsg;
            const toMediaSource = (src) => (typeof src === 'string' ? { url: src } : src);

            // 🛡️ [ANTI-ECO DETERMINÍSTICO] Pré-gera ID e registra no Redis ANTES do envio
            // Elimina 100% da race condition quando messages.upsert (fromMe) chega antes da Promise resolver
            const generateMsgId = () => `3EB0${crypto.randomBytes(10).toString('hex').toUpperCase()}`;
            const preMessageId = generateMsgId();
            const sendOpts = { messageId: preMessageId, ...(quoted ? { quoted } : {}) };
            const sendFallbackMessage = async (payload) => {
                const fallbackMsgId = generateMsgId();
                if (origin !== 'human_web') {
                    await aiStateStore.markAiSent(sessionId, fallbackMsgId, origin);
                }
                return sock.sendMessage(jid, payload, { messageId: fallbackMsgId });
            };
            const cleanMimetype = typeof mimetype === 'string' && mimetype.trim()
                ? mimetype.split(';')[0].trim()
                : undefined;
            const validMentions = Array.isArray(mentions) && mentions.length > 0 ? mentions : undefined;

            // Helper para montar botões nativeFlowMessage (Baileys v7)
            const buildNativeFlowButtons = (btnList = []) => btnList.map((b, idx) => {
                const btnType = b.type || 'quick_reply';
                const id = b.id || `btn_${idx + 1}`;
                const displayText = b.text || b.display_text || `Opção ${idx + 1}`;
                if (btnType === 'cta_url') {
                    return {
                        name: 'cta_url',
                        buttonParamsJson: JSON.stringify({ display_text: displayText, url: b.url || '', merchant_url: b.url || '' })
                    };
                }
                if (btnType === 'cta_call') {
                    return {
                        name: 'cta_call',
                        buttonParamsJson: JSON.stringify({ display_text: displayText, phone_number: b.phone || '' })
                    };
                }
                if (btnType === 'cta_copy') {
                    return {
                        name: 'cta_copy',
                        buttonParamsJson: JSON.stringify({ display_text: displayText, id, copy_code: b.copyCode || b.copy_code || '' })
                    };
                }
                return {
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({ display_text: displayText, id })
                };
            });

            const NATIVE_FLOW_ADDITIONAL_NODES = [
                {
                    tag: 'biz',
                    attrs: {},
                    content: [
                        {
                            tag: 'interactive',
                            attrs: { type: 'native_flow', v: '1' },
                            content: [{ tag: 'native_flow', attrs: { name: 'quick_reply' } }]
                        }
                    ]
                }
            ];

            if (origin === 'human_web' && companyId) {
                // Humano respondeu pela tela do Wancora CRM → pausa a IA imediatamente no Redis
                await aiStateStore.pauseAI(companyId, jid, 'human_web');
                if (content || caption) {
                    await aiStateStore.appendSessionTurn(companyId, jid, 'model', `[Atendente Humano]: ${content || caption}`);
                }
            } else {
                await aiStateStore.markAiSent(sessionId, preMessageId, origin);
            }
            
            switch (type) {
                case 'text':
                    sentMsg = await sock.sendMessage(jid, { 
                        text: content || "",
                        ...(validMentions ? { mentions: validMentions } : {})
                    }, sendOpts);
                    break;

                case 'image':
                    sentMsg = await sock.sendMessage(jid, {
                        image: toMediaSource(url),
                        caption: caption,
                        ...(viewOnce ? { viewOnce: true } : {}),
                        ...(validMentions ? { mentions: validMentions } : {})
                    }, sendOpts);
                    break;

                case 'video':
                    sentMsg = await sock.sendMessage(jid, {
                        video: toMediaSource(url),
                        caption: caption,
                        gifPlayback: false,
                        ...(viewOnce ? { viewOnce: true } : {}),
                        ...(validMentions ? { mentions: validMentions } : {})
                    }, sendOpts);
                    break;

                case 'ptt_live':
                case 'audio':
                    if ((ptt || type === 'ptt_live') && (typeof url === 'string' || Buffer.isBuffer(url))) {
                        try {
                            if (typeof url === 'string') {
                                const { buffer, waveform, duration } = await convertAudioToOpus(url);
                                sentMsg = await sock.sendMessage(jid, {
                                    audio: buffer,
                                    ptt: true,
                                    seconds: duration,
                                    mimetype: 'audio/ogg; codecs=opus',
                                    waveform: Buffer.from(waveform)
                                }, sendOpts);

                                if (companyId) {
                                    transcribeAudio(buffer, 'audio/ogg', companyId).then(text => {
                                        if (text && sentMsg.key.id) {
                                            supabase.from('messages').update({ transcription: text }).eq('whatsapp_id', sentMsg.key.id).eq('company_id', companyId).then();
                                        }
                                    }).catch(() => {});
                                }
                            } else {
                                sentMsg = await sock.sendMessage(jid, {
                                    audio: url,
                                    ptt: true,
                                    mimetype: mimetype || 'audio/ogg; codecs=opus'
                                }, sendOpts);
                            }
                        } catch (conversionError) {
                            sentMsg = await sock.sendMessage(jid, {
                                audio: toMediaSource(url),
                                ptt: type === 'ptt_live',
                                mimetype: mimetype || 'audio/mp4'
                            }, sendOpts);
                        }
                    } else {
                        sentMsg = await sock.sendMessage(jid, { audio: toMediaSource(url), ptt: false, mimetype: mimetype || 'audio/mp4' }, sendOpts);
                    }
                    break;

                case 'reaction':
                    if (!reaction?.messageId || !reaction?.emoji) throw new Error("Dados de reação inválidos");
                    sentMsg = await sock.sendMessage(jid, {
                        react: {
                            text: reaction.emoji,
                            key: { remoteJid: jid, fromMe: Boolean(reaction.fromMe), id: reaction.messageId }
                        }
                    });
                    break;

                case 'album': {
                    if (!Array.isArray(album) || album.length === 0) throw new Error("Álbum precisa de ao menos 1 mídia.");
                    const mediaItems = album.slice(0, 10).map(item =>
                        item.type === 'video'
                            ? { video: toMediaSource(item.url), caption: item.caption || undefined }
                            : { image: toMediaSource(item.url), caption: item.caption || undefined }
                    );
                    try {
                        sentMsg = await sock.sendMessage(jid, { album: mediaItems }, sendOpts);
                    } catch (albumErr) {
                        console.warn(`⚠️ [SENDER] Fallback de álbum para envio sequencial:`, albumErr.message);
                        for (const item of mediaItems) {
                            sentMsg = await sendFallbackMessage(item);
                            await delay(800);
                        }
                    }
                    break;
                }

                case 'interactive_buttons': {
                    if (!Array.isArray(buttons) || buttons.length === 0) throw new Error("Botões interativos inválidos.");
                    const nativeButtons = buildNativeFlowButtons(buttons);
                    let headerObj = { title: headerTitle || '', hasMediaAttachment: false };
                    if (url) {
                        try {
                            const mediaPrepared = await prepareWAMessageMedia(
                                { image: toMediaSource(url) },
                                { upload: sock.waUploadToServer }
                            );
                            headerObj = {
                                title: headerTitle || '',
                                hasMediaAttachment: true,
                                imageMessage: mediaPrepared.imageMessage
                            };
                        } catch (imgErr) {
                            console.warn(`⚠️ [SENDER] Falha ao anexar imagem no header de botões:`, imgErr.message);
                        }
                    }

                    const interactivePayload = {
                        viewOnceMessage: {
                            message: {
                                messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
                                interactiveMessage: {
                                    header: headerObj,
                                    body: { text: content || '' },
                                    footer: { text: footer || '' },
                                    nativeFlowMessage: { buttons: nativeButtons }
                                }
                            }
                        }
                    };

                    try {
                        const waMsg = generateWAMessageFromContent(jid, interactivePayload, { userJid: sock.user.id, messageId: preMessageId });
                        await sock.relayMessage(jid, waMsg.message, {
                            messageId: preMessageId,
                            additionalNodes: NATIVE_FLOW_ADDITIONAL_NODES
                        });
                        sentMsg = waMsg;
                    } catch (btnErr) {
                        console.warn(`⚠️ [SENDER] Botões interativos falharam (${btnErr.message}). Fallback=${fallbackMode}`);
                        if (fallbackMode === 'none') throw btnErr;
                        const quickReplies = buttons.filter(b => (b.type || 'quick_reply') === 'quick_reply');
                        if ((fallbackMode === 'poll' || fallbackMode === 'auto') && quickReplies.length >= 2) {
                            sentMsg = await sendFallbackMessage({
                                poll: {
                                    name: content || headerTitle || 'Escolha uma opção:',
                                    values: quickReplies.map(b => b.text || b.display_text || 'Opção'),
                                    selectableCount: 1
                                }
                            });
                        } else {
                            const fallbackLines = buttons.map((b, i) => {
                                const label = b.text || b.display_text || `Opção ${i + 1}`;
                                if (b.type === 'cta_url' && b.url) return `${i + 1}. ${label}: ${b.url}`;
                                if (b.type === 'cta_copy' && (b.copyCode || b.copy_code)) return `${i + 1}. ${label}: \`${b.copyCode || b.copy_code}\``;
                                if (b.type === 'cta_call' && b.phone) return `${i + 1}. ${label}: ${b.phone}`;
                                return `${i + 1}. ${label}`;
                            }).join('\n');
                            sentMsg = await sendFallbackMessage({
                                text: `${headerTitle ? `*${headerTitle}*\n\n` : ''}${content || ''}\n\n${fallbackLines}${footer ? `\n\n_${footer}_` : ''}`
                            });
                        }
                    }
                    break;
                }

                case 'interactive_list': {
                    if (!list || !Array.isArray(list.sections) || list.sections.length === 0) {
                        throw new Error("Lista interativa precisa de ao menos 1 seção.");
                    }
                    const listPayload = {
                        viewOnceMessage: {
                            message: {
                                messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
                                interactiveMessage: {
                                    header: { title: list.title || headerTitle || '', hasMediaAttachment: false },
                                    body: { text: content || list.description || 'Selecione uma opção:' },
                                    footer: { text: list.footer || footer || '' },
                                    nativeFlowMessage: {
                                        buttons: [
                                            {
                                                name: 'single_select',
                                                buttonParamsJson: JSON.stringify({
                                                    title: list.buttonText || 'Ver Opções',
                                                    sections: list.sections.map(sec => ({
                                                        title: sec.title || 'Opções',
                                                        rows: (sec.rows || []).map((row, rIdx) => ({
                                                            id: row.id || `row_${rIdx + 1}`,
                                                            title: row.title || `Item ${rIdx + 1}`,
                                                            description: row.description || ''
                                                        }))
                                                    }))
                                                })
                                            }
                                        ]
                                    }
                                }
                            }
                        }
                    };

                    try {
                        const waMsg = generateWAMessageFromContent(jid, listPayload, { userJid: sock.user.id, messageId: preMessageId });
                        await sock.relayMessage(jid, waMsg.message, {
                            messageId: preMessageId,
                            additionalNodes: NATIVE_FLOW_ADDITIONAL_NODES
                        });
                        sentMsg = waMsg;
                    } catch (listErr) {
                        console.warn(`⚠️ [SENDER] Lista interativa falhou (${listErr.message}). Aplicando fallback texto.`);
                        if (fallbackMode === 'none') throw listErr;
                        const flatOptions = list.sections.flatMap(s => (s.rows || []).map(r => `• *${r.title}*${r.description ? ` — ${r.description}` : ''}`)).join('\n');
                        sentMsg = await sendFallbackMessage({
                            text: `${list.title ? `*${list.title}*\n\n` : ''}${content || ''}\n\n${flatOptions}`
                        });
                    }
                    break;
                }

                case 'carousel': {
                    if (!carousel || !Array.isArray(carousel.cards) || carousel.cards.length === 0) {
                        throw new Error("Carrossel precisa de ao menos 1 card.");
                    }
                    try {
                        const preparedCards = [];
                        for (const c of carousel.cards.slice(0, 10)) {
                            let cardHeader = { title: c.title || '', hasMediaAttachment: false };
                            if (c.imageUrl) {
                                const media = await prepareWAMessageMedia(
                                    { image: toMediaSource(c.imageUrl) },
                                    { upload: sock.waUploadToServer }
                                );
                                cardHeader = {
                                    title: c.title || '',
                                    hasMediaAttachment: true,
                                    imageMessage: media.imageMessage
                                };
                            }
                            preparedCards.push({
                                header: cardHeader,
                                body: { text: c.body || '' },
                                footer: { text: c.footer || '' },
                                nativeFlowMessage: {
                                    buttons: buildNativeFlowButtons(c.buttons || [])
                                }
                            });
                        }

                        const carouselPayload = {
                            viewOnceMessage: {
                                message: {
                                    messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
                                    interactiveMessage: {
                                        body: { text: carousel.bodyText || content || '' },
                                        footer: { text: carousel.footerText || footer || '' },
                                        header: carousel.headerText ? { title: carousel.headerText, hasMediaAttachment: false } : undefined,
                                        carouselMessage: { cards: preparedCards }
                                    }
                                }
                            }
                        };

                        const waMsg = generateWAMessageFromContent(jid, carouselPayload, { userJid: sock.user.id, messageId: preMessageId });
                        await sock.relayMessage(jid, waMsg.message, {
                            messageId: preMessageId,
                            additionalNodes: NATIVE_FLOW_ADDITIONAL_NODES
                        });
                        sentMsg = waMsg;
                    } catch (carouselErr) {
                        console.warn(`⚠️ [SENDER] Carrossel falhou (${carouselErr.message}). Fallback=${fallbackMode}`);
                        if (fallbackMode === 'none') throw carouselErr;
                        for (const c of carousel.cards.slice(0, 10)) {
                            const linksText = (c.buttons || [])
                                .filter(b => b.url || b.copyCode)
                                .map(b => `${b.text || 'Link'}: ${b.url || b.copyCode}`)
                                .join('\n');
                            const cardCaption = `*${c.title || ''}*\n${c.body || ''}${linksText ? `\n\n${linksText}` : ''}`.trim();
                            if (c.imageUrl) {
                                sentMsg = await sendFallbackMessage({ image: toMediaSource(c.imageUrl), caption: cardCaption });
                            } else {
                                sentMsg = await sendFallbackMessage({ text: cardCaption });
                            }
                            await delay(900);
                        }
                    }
                    break;
                }

                case 'document': {
                    const inferDocumentMime = (fName, mediaUrl) => {
                        const raw = String(fName || (typeof mediaUrl === 'string' ? mediaUrl.split('?')[0] : '') || '').toLowerCase();
                        const ext = raw.includes('.') ? raw.split('.').pop() : '';
                        const map = {
                            html: 'text/html',
                            htm: 'text/html',
                            pdf: 'application/pdf',
                            doc: 'application/msword',
                            docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                            xls: 'application/vnd.ms-excel',
                            xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                            ppt: 'application/vnd.ms-powerpoint',
                            pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                            csv: 'text/csv',
                            txt: 'text/plain',
                            json: 'application/json',
                            xml: 'application/xml',
                            zip: 'application/zip',
                            rar: 'application/vnd.rar',
                            png: 'image/png',
                            jpg: 'image/jpeg',
                            jpeg: 'image/jpeg',
                            webp: 'image/webp',
                            mp4: 'video/mp4',
                            mp3: 'audio/mpeg',
                        };
                        return map[ext] || 'application/octet-stream';
                    };
                    const resolvedMime = (cleanMimetype && cleanMimetype !== 'application/octet-stream')
                        ? cleanMimetype
                        : inferDocumentMime(fileName, url);
                    let resolvedFileName = fileName || 'documento';
                    if (!fileName && typeof url === 'string') {
                        const rawSeg = url.split('?')[0].split('/').pop() || 'documento';
                        try { resolvedFileName = decodeURIComponent(rawSeg); } catch { resolvedFileName = rawSeg; }
                    }
                    sentMsg = await sock.sendMessage(jid, {
                        document: toMediaSource(url),
                        mimetype: resolvedMime,
                        fileName: resolvedFileName,
                        caption: caption
                    }, sendOpts);
                    break;
                }

                case 'sticker':
                    try {
                        const stickerBuffer = typeof url === 'string' ? await convertToSticker(url) : url; 
                        sentMsg = await sock.sendMessage(jid, { sticker: stickerBuffer }, sendOpts);
                    } catch (stickerErr) {
                        sentMsg = await sock.sendMessage(jid, { sticker: toMediaSource(url) }, sendOpts);
                    }
                    break;

                case 'poll':
                    if (!poll || !poll.name || !poll.options) throw new Error("Dados da enquete inválidos");
                    const cleanOptions = poll.options.map(opt => opt.trim()).filter(opt => opt.length > 0);
                    if (cleanOptions.length < 2) throw new Error("Enquete precisa de pelo menos 2 opções válidas.");
                    sentMsg = await sock.sendMessage(jid, {
                        poll: { name: poll.name.trim(), values: cleanOptions, selectableCount: Number(poll.selectableOptionsCount) || 1 }
                    }, sendOpts);
                    break;

                case 'location':
                    if (!location) throw new Error("Dados de localização inválidos");
                    sentMsg = await sock.sendMessage(jid, { location: { degreesLatitude: location.latitude, degreesLongitude: location.longitude } }, sendOpts);
                    break;

                case 'contact':
                    if (!contact || !contact.vcard) throw new Error("Dados de contato inválidos");
                    sentMsg = await sock.sendMessage(jid, { contacts: { displayName: contact.displayName, contacts: [{ vcard: contact.vcard }] } }, sendOpts);
                    break;

                case 'product':
                    if (!product || !product.productId) throw new Error("Produto inválido.");
                    sentMsg = await sock.sendMessage(jid, { 
                        product: {
                            productImage: product.productImageCount ? { url: url || '' } : undefined,
                            productId: product.productId,
                            title: product.title || 'Produto',
                            description: product.description,
                            currencyCode: product.currencyCode || 'BRL',
                            priceAmount1000: product.priceAmount1000 || 0,
                            retailerId: "WhatsApp",
                            url: "", 
                            productImageCount: 1 
                        },
                        businessOwnerJid: normalizeJid(sock.user.id)
                    }, sendOpts);
                    break;

                case 'card': {
                    if (!card || !card.link) throw new Error("Card precisa de um link.");
                    
                    // Envio 100% compatível com Meta (Android/iOS/Web): inclui o link real no texto
                    // para o WhatsApp gerar Link Preview nativo sem risco de descarte silencioso de externalAdReply.
                    const cardLines = [
                        card.title ? `*${card.title.trim()}*` : null,
                        card.description ? card.description.trim() : null,
                        card.link.trim()
                    ].filter(Boolean).join('\n\n');

                    let thumbBuffer = undefined;
                    if (card.thumbnailUrl) {
                        thumbBuffer = await generateThumbnail(card.thumbnailUrl);
                    }

                    if (thumbBuffer) {
                        // Se o usuário informou imagem customizada, envia imagem com legenda + link (entrega 100% garantida)
                        sentMsg = await sock.sendMessage(jid, {
                            image: thumbBuffer,
                            caption: cardLines
                        }, sendOpts);
                    } else {
                        sentMsg = await sock.sendMessage(jid, {
                            text: cardLines
                        }, sendOpts);
                    }
                    break;
                }

                case 'pix': {
                    // Envio 100% confiável (nativeFlowMessage/cta_copy sofre descarte silencioso pela Meta em contas comuns).
                    // Texto formatado nativo com a chave em monoespaçado garante 100% de entrega em Android/iOS/Web.
                    const pixKey = String(url || '').trim();
                    const pixHeader = caption ? `*${caption.trim()}*` : '*Pagamento via PIX*';
                    const pixBody = content && !content.includes(pixKey)
                        ? `${content.trim()}\n\n*Chave PIX:*\n\`\`\`${pixKey}\`\`\``
                        : (content || `${pixHeader}\n\n*Chave PIX:*\n\`\`\`${pixKey}\`\`\``);

                    sentMsg = await sock.sendMessage(jid, {
                        text: `💠 ${pixBody}`
                    }, sendOpts);
                    break;
                }

                default:
                    sentMsg = await sock.sendMessage(jid, { text: content || "" }, sendOpts);
            }

            // Padrão Evolution API: armazena proto.Message em RAM escopado por sessionId para retry de Bad MAC
            if (sentMsg?.key?.id && sentMsg?.message) {
                cacheSentMessage(sentMsg, sessionId);
            }

            // Confirma também o ID real retornado pelo Baileys (cobre relayMessage/PIX/poll/card)
            if (origin !== 'human_web' && sentMsg?.key?.id && sentMsg.key.id !== preMessageId) {
                await aiStateStore.markAiSent(sessionId, sentMsg.key.id, origin);
            }

            // 🎯 [LEAD TRACKER] Registra TODA mensagem enviada (IA, Campanha, Humano Web, Agenda) com tracking_code
            if (companyId && sentMsg?.key?.id && !jid.includes('@g.us')) {
                const displayBody = content || caption || (type === 'document' && fileName ? fileName : `[${type}]`);
                leadTracker.recordMessage(companyId, {
                    remote_jid: jid,
                    jid: !jid.includes('@lid') ? jid : null,
                    lid: jid.includes('@lid') ? jid : null,
                    phone: !jid.includes('@lid') ? jid.split('@')[0].replace(/\D/g, '') : null,
                    session_id: sessionId,
                    whatsapp_id: sentMsg.key.id,
                    direction: 'out',
                    origin: origin || 'system',
                    content: displayBody,
                    message_type: type || 'text',
                    timestamp: new Date()
                });
            }

            // Espelho visual no Chat: mensagens enviadas por Campanhas, IA ou Agenda são gravadas
            // em public.messages para aparecerem imediatamente no /chat e no Inbox!
            if (origin !== 'human_web' && companyId && sentMsg?.key?.id) {
                const displayBody = content || caption || (type === 'document' && fileName ? fileName : `[${type}]`);
                const cleanPhone = jid.includes('@s.whatsapp.net') ? jid.split('@')[0].replace(/\D/g, '') : null;

                (async () => {
                    try {
                        if (!jid.includes('@g.us')) {
                            await supabase.from('contacts').upsert({
                                company_id: companyId,
                                jid,
                                ...(cleanPhone ? { phone: cleanPhone } : {}),
                                last_message_at: new Date(),
                                is_ignored: false,
                                updated_at: new Date()
                            }, { onConflict: 'company_id, jid' });
                        }
                        await supabase.from('messages').upsert({
                            company_id: companyId,
                            session_id: sessionId,
                            remote_jid: jid,
                            whatsapp_id: sentMsg.key.id,
                            from_me: true,
                            message_type: type || 'text',
                            content: displayBody,
                            media_url: typeof url === 'string' ? url : null,
                            status: 'sent',
                            ai_processed: true,
                            created_at: new Date()
                        }, { onConflict: 'remote_jid, whatsapp_id' });
                    } catch {}
                })();
            }

            return sentMsg;

        } catch (err) {
            console.error(`❌ [SENDER] Erro de envio para ${jid}:`, err.message);
            throw err;
        }
    });
};
