// =============================================================================
// ⚡ MOTOR DIRETO DE IA AO VIVO NO BAILEYS (SEM DEPENDÊNCIA DE BULLMQ/REDIS)
// =============================================================================
// Respostas e análises de conversas recebidas ao vivo rodam DIRETAMENTE no
// runtime do Baileys em memória, com debounce inteligente (agrupa rajadas,
// observa digitação/gravação e aguarda transcrição de áudio).
//
// Mensagens programadas (campanhas, cadências, fluxos agendados) continuam nos
// seus workers dedicados (campaignWorker / cadenceWorker / flowExecutionEngine).
// Isso garante:
//   - Zero falha por queda de Redis (ECONNREFUSED / ETIMEDOUT / Missing key)
//   - Zero erro de CONCURRENCY_LOCK do BullMQ
//   - Latência mínima de resposta para leads de campanha
// =============================================================================

import { internalProcessAI } from './sentinel.js';
import { aiStateStore } from '../ai/aiStateStore.js';

// Mantido como null por compatibilidade de exports (IA ao vivo não usa BullMQ)
export const aiQueue = null;

// Buffer em RAM por contato: `${company_id}:${contactKey}` -> { messages, timer, firstAt, transcriptWaits }
const liveMessageBuffers = new Map();

// Tempos do Observador Inteligente (otimizado para resposta rápida ao vivo)
const BASE_DEBOUNCE_MS   = 4000;  // 4s de silêncio após a última mensagem
const TYPING_EXTEND_MS   = 3500;  // +3.5s enquanto cliente estiver digitando ou gravando áudio
const TRANSCRIPT_WAIT_MS = 2500;  // +2.5s aguardando transcrição de áudio em RAM/Redis
const MAX_OBSERVE_MS     = 30000; // Teto máximo de 30s de espera
const MAX_TRANSCRIPT_WAITS = 3;

/**
 * Resolve o conteúdo textual consolidado de um lote de mensagens,
 * buscando transcrições de áudio diretamente do Redis/RAM.
 */
const consolidateBatchContent = async (messages) => {
    const parts = [];
    for (const m of messages) {
        if (m.message_type === 'audio' || m.message_type === 'ptt') {
            const transcript = m.transcription || await aiStateStore.getTranscript(m.whatsapp_id).catch(() => null);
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
 * Executa o Sentinel diretamente no runtime ao vivo do Baileys.
 * Se a sessão estiver reconectando no exato instante (SESSION_NOT_FOUND),
 * agenda 1 retry leve em 15s (e o Recovery Watchdog cobre quedas maiores).
 */
const executeLiveSentinel = async (consolidatedData, contactKey, attempt = 1) => {
    try {
        await internalProcessAI(consolidatedData);
    } catch (err) {
        const errMsg = err?.message || String(err);
        if (errMsg === 'SESSION_NOT_FOUND' && attempt < 2) {
            console.warn(`[WARN] [BAILEYS LIVE AI] Sessão reconectando para ${contactKey}. Retry direto em 15s (tentativa ${attempt + 1}/2)...`);
            setTimeout(() => {
                executeLiveSentinel({ ...consolidatedData, is_recovery: true }, contactKey, attempt + 1);
            }, 15000);
            return;
        }
        console.error(`[ERROR] [BAILEYS LIVE AI] Falha ao processar resposta para ${contactKey}: ${errMsg}`);
    }
};

/**
 * Entrada principal da Pista 1 (IA ao vivo direta no Baileys).
 * Acumula rajadas de mensagens em RAM, observa digitação/gravação e dispara
 * o Sentinel diretamente sem fila BullMQ.
 */
export const enqueueAIAfterDebounce = async (messageData) => {
    const { remote_jid, company_id } = messageData;
    if (!remote_jid || !company_id) return;

    // Trava rápida: se humano já assumiu a conversa, nem entra no buffer
    const pauseState = await aiStateStore.isAIPaused(company_id, remote_jid).catch(() => ({ paused: false }));
    if (pauseState.paused) {
        return;
    }

    const contactKey = aiStateStore.normalizeContactKey(remote_jid);
    const cacheKey = `${company_id}:${contactKey}`;

    if (!liveMessageBuffers.has(cacheKey)) {
        liveMessageBuffers.set(cacheKey, {
            messages: [messageData],
            timer: null,
            firstAt: Date.now(),
            transcriptWaits: 0
        });
    } else {
        const buffer = liveMessageBuffers.get(cacheKey);
        buffer.messages.push(messageData);
        if (buffer.timer) {
            clearTimeout(buffer.timer);
            buffer.timer = null;
        }
    }

    const buffer = liveMessageBuffers.get(cacheKey);

    const checkAndExecute = async () => {
        const currentBuffer = liveMessageBuffers.get(cacheKey);
        if (!currentBuffer) return;

        // 1. Revalida pausa humana antes de responder
        const currentPause = await aiStateStore.isAIPaused(company_id, contactKey).catch(() => ({ paused: false }));
        if (currentPause.paused) {
            liveMessageBuffers.delete(cacheKey);
            return;
        }

        const elapsedTotal = Date.now() - currentBuffer.firstAt;

        // 2. Observador de digitação / gravação ao vivo
        const clientActive = await aiStateStore.isClientActive(company_id, contactKey).catch(() => false);
        if (clientActive && elapsedTotal < MAX_OBSERVE_MS) {
            currentBuffer.timer = setTimeout(checkAndExecute, TYPING_EXTEND_MS);
            return;
        }

        // 3. Aguarda transcrição de áudio em andamento (se houver)
        if (currentBuffer.transcriptWaits < MAX_TRANSCRIPT_WAITS) {
            let hasPendingTranscript = false;
            for (const m of currentBuffer.messages) {
                if ((m.message_type === 'audio' || m.message_type === 'ptt') && m.whatsapp_id) {
                    const pending = await aiStateStore.isTranscriptPending(m.whatsapp_id).catch(() => false);
                    if (pending) {
                        hasPendingTranscript = true;
                        break;
                    }
                }
            }
            if (hasPendingTranscript) {
                currentBuffer.transcriptWaits += 1;
                currentBuffer.timer = setTimeout(checkAndExecute, TRANSCRIPT_WAIT_MS);
                return;
            }
        }

        // 4. Flush atômico da RAM e execução direta no Sentinel (não bloqueia Event Loop)
        const finalMessages = [...currentBuffer.messages];
        liveMessageBuffers.delete(cacheKey);

        const combinedContent = await consolidateBatchContent(finalMessages);
        if (!combinedContent) return;

        const lastMsg = finalMessages[finalMessages.length - 1];
        const lastTranscript = (lastMsg.message_type === 'audio' || lastMsg.message_type === 'ptt')
            ? (lastMsg.transcription || await aiStateStore.getTranscript(lastMsg.whatsapp_id).catch(() => null))
            : null;

        const consolidatedData = {
            ...lastMsg,
            content: combinedContent,
            transcription: lastTranscript || lastMsg.transcription || null,
            batchedCount: finalMessages.length,
            batchedIds: finalMessages.map(m => m.whatsapp_id).filter(Boolean)
        };

        // Dispara assincronamente sem bloquear o timer/socket do Baileys
        setImmediate(() => {
            executeLiveSentinel(consolidatedData, contactKey, 1);
        });
    };

    // Mensagens de recovery já esperaram no vácuo — executam quase imediatamente (500ms)
    const delayMs = messageData.is_recovery ? 500 : BASE_DEBOUNCE_MS;
    buffer.timer = setTimeout(checkAndExecute, delayMs);
};
