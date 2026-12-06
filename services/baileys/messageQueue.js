// =============================================================================
// ⚡ FILA ISOLADA POR SESSÃO EM RAM (HOT-PATH DIRETO DO BAILEYS — ZERO REDIS)
// =============================================================================
// Processa 100% das mensagens recebidas ao vivo do Baileys diretamente em RAM
// com isolamento por sessão (concorrência controlada, sem bloquear o Event Loop
// do listener.js e 100% imune a quedas/instabilidades do Redis).
// =============================================================================

import { handleMessage } from './handlers/messageHandler.js';

// Mantido como null por compatibilidade de exports (mensagens ao vivo não usam BullMQ)
export const messageQueue = null;

// Map local isolado por sessão: sessionId -> { queue: [], activeWorkers: number }
const sessionQueues = new Map();
const CONCURRENCY_PER_SESSION = 5;
const TASK_TIMEOUT_MS = 90_000;

const getSessionState = (sessionId) => {
    if (!sessionQueues.has(sessionId)) {
        sessionQueues.set(sessionId, { queue: [], activeWorkers: 0 });
    }
    return sessionQueues.get(sessionId);
};

const withTimeout = (promise, ms, label = 'task') => {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout (${ms}ms) excedido: ${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const processNextRAM = async (sessionId) => {
    const state = getSessionState(sessionId);
    if (state.activeWorkers >= CONCURRENCY_PER_SESSION || state.queue.length === 0) return;

    state.activeWorkers++;
    const task = state.queue.shift();

    try {
        await withTimeout(
            handleMessage(
                task.msg,
                task.sock,
                task.companyId,
                task.sessionId,
                task.isRealtime,
                null,
                { fetchProfilePic: task.isRealtime }
            ),
            TASK_TIMEOUT_MS,
            `msg:${task.msg?.key?.id}`
        );
    } catch (error) {
        console.error(`[ERROR] [BAILEYS QUEUE:${sessionId}] Falha ao processar msg ${task.msg?.key?.id}: ${error?.message || error}`);
    } finally {
        state.activeWorkers--;
        if (state.activeWorkers === 0 && state.queue.length === 0) {
            sessionQueues.delete(sessionId);
        }
        if (state.queue.length > 0) {
            setImmediate(() => processNextRAM(sessionId));
        }
    }
};

/**
 * Enfileira uma mensagem recebida do Baileys na fila isolada em RAM da sessão.
 * Não bloqueia o listener.js e não depende de Redis/BullMQ.
 */
export const enqueueMessage = (msg, sock, companyId, sessionId, isRealtime) => {
    const state = getSessionState(sessionId);
    state.queue.push({ msg, sock, companyId, sessionId, isRealtime });
    setImmediate(() => processNextRAM(sessionId));
};

export const getQueueStats = () => {
    let totalPending = 0;
    let totalActive = 0;
    const detail = {};

    for (const [sessionId, state] of sessionQueues.entries()) {
        totalPending += state.queue.length;
        totalActive += state.activeWorkers;
        detail[sessionId] = { pending: state.queue.length, active: state.activeWorkers };
    }

    return { sessions: sessionQueues.size, totalPending, totalActive, detail };
};

export const drainSessionQueue = (sessionId) => {
    sessionQueues.delete(sessionId);
};
