import { Queue, Worker } from 'bullmq';
import getRedisClient from '../redisClient.js';
import { Logger } from '../../utils/logger.js';
import { internalProcessAI } from './sentinel.js';
import { aiStateStore } from '../ai/aiStateStore.js';

const redisConnection = getRedisClient();

export const aiQueue = redisConnection ? new Queue('ai_processing_queue', { connection: redisConnection }) : null;

// Mapa local para debouncing RAM (Fallback quando Redis indisponível)
const messageBuffers = new Map();

// Tempos do Observador Inteligente
const BASE_DEBOUNCE_MS = 6000;      // 6s de silêncio após a última mensagem
const TYPING_EXTEND_MS = 4000;      // +4s enquanto cliente estiver digitando ou gravando áudio
const TRANSCRIPT_WAIT_MS = 3000;    // +3s aguardando transcrição de áudio em RAM/Redis
const MAX_OBSERVE_MS = 45000;       // Teto máximo de 45s de espera (evita travar com cursor aberto)
const BUFFER_KEY_TTL_SEC = 180;     // TTL de segurança das chaves de buffer no Redis

// Script Lua atômico: lê todos os itens da lista e remove listKey + timeKey em uma única operação
const ATOMIC_FLUSH_LUA = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
redis.call('DEL', KEYS[1], KEYS[2])
return items
`;

/**
 * Resolve o conteúdo textual consolidado de um lote de mensagens,
 * buscando transcrições de áudio diretamente do Redis (sem consultar tabela messages).
 */
const consolidateBatchContent = async (messages) => {
    const parts = [];
    for (const m of messages) {
        if (m.message_type === 'audio' || m.message_type === 'ptt') {
            const transcript = m.transcription || await aiStateStore.getTranscript(m.whatsapp_id);
            if (transcript) {
                parts.push(`[Áudio Transcrito]: ${transcript}`);
            } else {
                parts.push(`[O cliente enviou um áudio que não pôde ser transcrito no momento]`);
            }
        } else if (m.content && String(m.content).trim().length > 0) {
            parts.push(String(m.content).trim());
        } else if (m.message_type === 'image') {
            parts.push(`[Imagem enviada pelo cliente]`);
        } else if (m.message_type === 'video' || m.message_type === 'document') {
            parts.push(`[Arquivo (${m.message_type}) enviado pelo cliente]`);
        }
    }
    return parts.join('\n');
};

/**
 * Entrada principal da Pista 1 (IA).
 * Acumula rajadas de mensagens do mesmo contato no Redis e observa digitação/gravação
 * antes de consolidar e enviar tudo junto para o Sentinel.
 */
export const enqueueAIAfterDebounce = async (messageData) => {
    const { remote_jid, company_id } = messageData;

    // Trava rápida: se humano já assumiu a conversa no Redis, nem entra no buffer
    const pauseState = await aiStateStore.isAIPaused(company_id, remote_jid);
    if (pauseState.paused) {
        console.log(`⏸️ [AI DEBOUNCE] IA pausada (${pauseState.reason}) para ${remote_jid}. Ignorando.`);
        return;
    }

    if (!aiQueue || !redisConnection || redisConnection.status !== 'ready') {
        console.warn("⚠️ [SENTINEL] Fallback: Sem Redis pronto. Processando debounce na RAM.");
        processDebounceInMemory(messageData);
        return;
    }

    const contactKey = aiStateStore.normalizeContactKey(remote_jid);
    const listKey = `ai_buffer_list:${company_id}:${contactKey}`;
    const timeKey = `ai_buffer_time:${company_id}:${contactKey}`;
    const now = Date.now();

    try {
        // Enfileira mensagem e renova TTL de segurança
        const pipeline = redisConnection.pipeline();
        pipeline.rpush(listKey, JSON.stringify(messageData));
        pipeline.expire(listKey, BUFFER_KEY_TTL_SEC);
        pipeline.set(timeKey, now.toString(), 'EX', BUFFER_KEY_TTL_SEC);
        await pipeline.exec();

        // Agenda a verificação de silêncio daqui a 6 segundos
        await aiQueue.add('check_debounce', {
            listKey,
            timeKey,
            remote_jid,
            contactKey,
            company_id,
            timestamp: now,
            firstEnqueuedAt: now,
            transcriptWaits: 0
        }, {
            delay: BASE_DEBOUNCE_MS,
            removeOnComplete: true,
            removeOnFail: true,
            jobId: `debounce_${company_id}_${contactKey}_${now}`
        });

        console.log(`📥 [AI DEBOUNCE] Mensagem acumulada no Redis para ${contactKey}`);
    } catch (e) {
        Logger.error('sentinel', `Falha ao gerenciar debounce no Redis: ${e.message}`, {}, company_id);
        processDebounceInMemory(messageData);
    }
};

/**
 * =========================================================================
 * WORKER BULLMQ (PISTA 1 — HOT PATH DA IA)
 * =========================================================================
 */
let aiWorker = null;

const serverRole = process.env.SERVER_ROLE || 'monolith';
const shouldRunWorker = serverRole === 'monolith' || serverRole === 'worker';

if (redisConnection && shouldRunWorker) {
    aiWorker = new Worker('ai_processing_queue', async (job) => {
        // --- CASO A: Observador de Silêncio + Presença + Transcrição ---
        if (job.name === 'check_debounce') {
            const {
                listKey,
                timeKey,
                remote_jid,
                contactKey,
                company_id,
                timestamp,
                firstEnqueuedAt = timestamp,
                transcriptWaits = 0
            } = job.data;

            try {
                // 1. Se humano assumiu nesse intervalo, limpa buffer e aborta
                const pauseState = await aiStateStore.isAIPaused(company_id, contactKey);
                if (pauseState.paused) {
                    await redisConnection.del(listKey, timeKey);
                    console.log(`⏸️ [AI DEBOUNCE] Intervenção humana detectada (${pauseState.reason}). Buffer descartado para ${contactKey}.`);
                    return;
                }

                // 2. Verifica se chegou mensagem mais nova (este job caducou)
                const lastTimeStr = await redisConnection.get(timeKey);
                if (!lastTimeStr) return;

                const lastTime = parseInt(lastTimeStr, 10);
                if (timestamp < lastTime) {
                    return;
                }

                const elapsedTotal = Date.now() - firstEnqueuedAt;

                // 3. OBSERVADOR DE DIGITAÇÃO / GRAVAÇÃO (composing / recording)
                const clientActive = await aiStateStore.isClientActive(company_id, contactKey);
                if (clientActive && elapsedTotal < MAX_OBSERVE_MS) {
                    console.log(`👀 [AI DEBOUNCE] Cliente digitando/gravando (${contactKey}). Mantendo observação (+${TYPING_EXTEND_MS / 1000}s)...`);
                    const newNow = Date.now();
                    await redisConnection.set(timeKey, newNow.toString(), 'EX', BUFFER_KEY_TTL_SEC);
                    await aiQueue.add('check_debounce', {
                        listKey,
                        timeKey,
                        remote_jid,
                        contactKey,
                        company_id,
                        timestamp: newNow,
                        firstEnqueuedAt,
                        transcriptWaits
                    }, {
                        delay: TYPING_EXTEND_MS,
                        removeOnComplete: true,
                        removeOnFail: true,
                        jobId: `debounce_${company_id}_${contactKey}_${newNow}`
                    });
                    return;
                }

                // 4. Verifica se há áudio no buffer com transcrição ainda em andamento no Redis
                const peekRaw = await redisConnection.lrange(listKey, 0, -1);
                if (!peekRaw || peekRaw.length === 0) {
                    await redisConnection.del(listKey, timeKey);
                    return;
                }
                const peekMsgs = peekRaw.map(m => JSON.parse(m));
                if (transcriptWaits < 3) {
                    let hasPendingTranscript = false;
                    for (const m of peekMsgs) {
                        if ((m.message_type === 'audio' || m.message_type === 'ptt') && m.whatsapp_id) {
                            if (await aiStateStore.isTranscriptPending(m.whatsapp_id)) {
                                hasPendingTranscript = true;
                                break;
                            }
                        }
                    }
                    if (hasPendingTranscript) {
                        console.log(`🎙️ [AI DEBOUNCE] Aguardando transcrição de áudio em RAM/Redis (${contactKey})...`);
                        const newNow = Date.now();
                        await redisConnection.set(timeKey, newNow.toString(), 'EX', BUFFER_KEY_TTL_SEC);
                        await aiQueue.add('check_debounce', {
                            listKey,
                            timeKey,
                            remote_jid,
                            contactKey,
                            company_id,
                            timestamp: newNow,
                            firstEnqueuedAt,
                            transcriptWaits: transcriptWaits + 1
                        }, {
                            delay: TRANSCRIPT_WAIT_MS,
                            removeOnComplete: true,
                            removeOnFail: true,
                            jobId: `debounce_${company_id}_${contactKey}_${newNow}`
                        });
                        return;
                    }
                }

                // 5. FLUSH ATÔMICO VIA LUA (zero race condition / zero perda de mensagem)
                const rawMsgs = await redisConnection.eval(ATOMIC_FLUSH_LUA, 2, listKey, timeKey);
                if (!rawMsgs || rawMsgs.length === 0) return;

                const finalMessages = rawMsgs.map(m => JSON.parse(m));
                const combinedContent = await consolidateBatchContent(finalMessages);
                if (!combinedContent) return;

                const lastMsg = finalMessages[finalMessages.length - 1];
                const lastTranscript = (lastMsg.message_type === 'audio' || lastMsg.message_type === 'ptt')
                    ? (lastMsg.transcription || await aiStateStore.getTranscript(lastMsg.whatsapp_id))
                    : null;

                const consolidatedData = {
                    ...lastMsg,
                    content: combinedContent,
                    transcription: lastTranscript || lastMsg.transcription || null,
                    batchedCount: finalMessages.length,
                    batchedIds: finalMessages.map(m => m.whatsapp_id).filter(Boolean)
                };

                await aiQueue.add('process_ai', consolidatedData, {
                    attempts: 5,
                    backoff: { type: 'exponential', delay: 15000 },
                    removeOnComplete: true,
                    removeOnFail: { count: 200 },
                    jobId: `ai_${company_id}_${contactKey}_${Date.now()}`
                });
                console.log(`🚀 [AI DEBOUNCE] Lote de ${finalMessages.length} msg(s) consolidado para ${contactKey}.`);

            } catch (err) {
                console.error(`❌ [AI WORKER] Erro no check_debounce para ${remote_jid}:`, err.message);
            }
            return;
        }

        // --- CASO B: Processamento do Sentinel ---
        const messageData = job.data;
        console.log(`⚙️ [AI WORKER] Processando Job ${job.id} para ${messageData.remote_jid}`);
        await internalProcessAI(messageData);

    }, {
        connection: redisConnection,
        concurrency: 5,
        limiter: {
            max: 20,
            duration: 1000
        }
    });

    aiWorker.on('completed', (job) => {
        if (job.name === 'process_ai') {
            console.log(`✅ [AI WORKER] Job ${job.id} concluído com sucesso.`);
        }
    });

    aiWorker.on('failed', (job, err) => {
        console.error(`❌ [AI WORKER] Job ${job?.id} falhou:`, err?.message);
    });
}

// Fallback em memória caso Redis não esteja online
const processDebounceInMemory = (messageData) => {
    const { remote_jid, company_id } = messageData;
    const contactKey = aiStateStore.normalizeContactKey(remote_jid);
    const cacheKey = `${company_id}:${contactKey}`;

    if (!messageBuffers.has(cacheKey)) {
        messageBuffers.set(cacheKey, { messages: [messageData], timer: null, firstAt: Date.now() });
    } else {
        const buffer = messageBuffers.get(cacheKey);
        buffer.messages.push(messageData);
        if (buffer.timer) clearTimeout(buffer.timer);
    }
    const buffer = messageBuffers.get(cacheKey);

    const checkAndExecute = async () => {
        const pauseState = await aiStateStore.isAIPaused(company_id, contactKey);
        if (pauseState.paused) {
            messageBuffers.delete(cacheKey);
            return;
        }

        const active = await aiStateStore.isClientActive(company_id, contactKey);
        if (active && (Date.now() - buffer.firstAt) < MAX_OBSERVE_MS) {
            buffer.timer = setTimeout(checkAndExecute, TYPING_EXTEND_MS);
            return;
        }

        const finalMessages = [...buffer.messages];
        messageBuffers.delete(cacheKey);
        const combinedContent = await consolidateBatchContent(finalMessages);
        if (!combinedContent) return;

        const lastMsg = finalMessages[finalMessages.length - 1];
        const consolidatedData = {
            ...lastMsg,
            content: combinedContent,
            batchedCount: finalMessages.length,
            batchedIds: finalMessages.map(m => m.whatsapp_id).filter(Boolean)
        };

        try {
            await internalProcessAI(consolidatedData);
        } catch (e) {
            console.error(`❌ [SENTINEL (RAM)] Erro na fila de ${contactKey}:`, e.message);
        }
    };

    buffer.timer = setTimeout(checkAndExecute, BASE_DEBOUNCE_MS);
};
