import { BufferJSON, initAuthCreds, proto } from 'baileys';
import { createClient } from '@supabase/supabase-js';

// Cliente Supabase Service Role
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// Valida payload antes de persistir em JSONB (compatível com Baileys v7: string, array e object)
const isValidPayload = (payload) => {
    if (payload === null || payload === undefined) return false;
    if (typeof payload === 'string') return payload.length > 0;
    if (Array.isArray(payload)) return true; // device-list pode ser []
    if (typeof payload === 'object') return Object.keys(payload).length > 0;
    return true;
};

// 🛡️ REVISÃO DE SERIALIZAÇÃO (Baileys v7: lid-mapping=string, device-list=string[], app-state-sync-key=proto)
const fixBuffer = (data, type = null) => {
    if (data === null || data === undefined) return null;
    try {
        // Primitivos e arrays simples (ex: lid-mapping, device-list)
        if (typeof data === 'string') {
            // Se for string JSON serializada de objeto, tenta reviver; senão retorna a string pura (lid-mapping)
            if (data.startsWith('{') || data.startsWith('[')) {
                try {
                    const parsed = JSON.parse(data, BufferJSON.reviver);
                    if (type === 'app-state-sync-key' && parsed) {
                        return proto.Message.AppStateSyncKeyData.fromObject(parsed);
                    }
                    return parsed;
                } catch {
                    return data;
                }
            }
            return data;
        }

        if (Buffer.isBuffer(data)) return data;
        if (Array.isArray(data)) return data;

        if (typeof data === 'object' && data.type === 'Buffer' && Array.isArray(data.data)) {
            return Buffer.from(data.data);
        }

        // Revive Buffers aninhados via BufferJSON.reviver (pre-key, session, tctoken, creds, app-state-sync-key)
        const revived = JSON.parse(JSON.stringify(data), BufferJSON.reviver);
        if (type === 'app-state-sync-key' && revived) {
            return proto.Message.AppStateSyncKeyData.fromObject(revived);
        }
        return revived;
    } catch (e) {
        console.warn(`[AUTH] Falha ao recuperar chave (${type || 'unknown'}). Regenerando...`, e.message);
        return null;
    }
};

// 🔥 MEMÓRIA RAM GLOBAL PARA AS CHAVES: O Fim do Bad MAC
// Evita que o Baileys fique travado esperando o Supabase responder pela rede.
const sessionCaches = new Map();
// Controle de rate-limit de logs e sessões deletadas (evita flood de fetch failed e FK 23503)
const deletedAuthSessions = new Set();
const authErrLogThrottle = new Map();
const pendingCriticalBuffers = new Map(); // sessionId -> Map<`${type}:${id}`, { type, id, value }>
const pendingCriticalTimers = new Map();

const logAuthThrottled = (sessionId, level, msg) => {
    const key = `${sessionId}:${level}`;
    const now = Date.now();
    const last = authErrLogThrottle.get(key) || 0;
    if (now - last < 30000) return;
    authErrLogThrottle.set(key, now);
    if (level === 'ERROR') console.error(`[ERROR] [AUTH] ${msg}`);
    else console.warn(`[WARN] [AUTH] ${msg}`);
};

const getSessionCache = (sessionId) => {
    if (!sessionCaches.has(sessionId)) {
        sessionCaches.set(sessionId, {
            keys: new Map(),      // Leitura imediata (0ms)
            writes: new Map(),    // Fila para gravar no Supabase
            isFlushing: false,
            lastFlush: 0
        });
    }
    return sessionCaches.get(sessionId);
};

// Função que roda no fundo para salvar no banco de dados em lotes
const flushToDB = async (sessionId) => {
    if (deletedAuthSessions.has(sessionId)) return;
    const cache = sessionCaches.get(sessionId);
    if (!cache || cache.isFlushing || cache.writes.size === 0) return;
    
    // Debounce Reduzido: 100ms (Mais agressivo para evitar Bad MAC em reconexões rápidas)
    const now = Date.now();
    if (now - cache.lastFlush < 100) {
        if (!cache.flushTimer) {
            cache.flushTimer = setTimeout(() => {
                cache.flushTimer = null;
                flushToDB(sessionId);
            }, 100);
        }
        return;
    }

    cache.isFlushing = true;
    cache.lastFlush = now;
    let currentWrites = new Map();
    
    try {
        const rowsToUpsert = [];
        const idsToDelete = [];
        
        // Separa as chaves atuais e limpa a fila para receber as próximas
        currentWrites = new Map(cache.writes);
        cache.writes.clear();

        for (const [cacheKey, value] of currentWrites.entries()) {
            const [type, id] = cacheKey.split('::');
            
            if (value !== null && value !== undefined) {
                // Validação de Payload compatível com Baileys v7 (string, array, object)
                const stringified = JSON.stringify(value, BufferJSON.replacer);
                const payload = JSON.parse(stringified);
                
                if (isValidPayload(payload)) {
                    rowsToUpsert.push({
                        session_id: sessionId,
                        data_type: type,
                        key_id: id,
                        payload: payload,
                        updated_at: new Date()
                    });
                }
            } else {
                idsToDelete.push({ type, id });
            }
        }

        if (rowsToUpsert.length > 0) {
            // Usa upsert com onConflict para garantir atomicidade
            const { error } = await supabase.from('baileys_auth_state').upsert(rowsToUpsert, { 
                onConflict: 'session_id,data_type,key_id',
                ignoreDuplicates: false 
            });
            if (error) throw error;
        }

        if (idsToDelete.length > 0) {
            const byType = new Map();
            for (const item of idsToDelete) {
                if (!byType.has(item.type)) byType.set(item.type, []);
                byType.get(item.type).push(item.id);
            }
            for (const [dataType, idList] of byType.entries()) {
                for (let i = 0; i < idList.length; i += 200) {
                    const { error: delErr } = await supabase.from('baileys_auth_state')
                        .delete()
                        .eq('session_id', sessionId)
                        .eq('data_type', dataType)
                        .in('key_id', idList.slice(i, i + 200));
                    if (delErr) {
                        logAuthThrottled(sessionId, 'WARN', `Falha ao deletar chaves ${dataType} (${sessionId}): ${delErr.message}`);
                    }
                }
            }
        }
    } catch (e) {
        const errMsg = e?.message || String(e);
        const isFkDeleted = e?.code === '23503' || errMsg.includes('foreign key constraint') || errMsg.includes('violates foreign key') || errMsg.includes('fk_baileys_auth_instances');

        if (isFkDeleted) {
            deletedAuthSessions.add(sessionId);
            clearSessionCache(sessionId);
            logAuthThrottled(sessionId, 'WARN', `Instância ${sessionId} não existe mais no banco (FK 23503). Destruindo Sessão Zumbi.`);
            import('../services/baileys/connection.js')
                .then(({ killSession }) => killSession(sessionId))
                .catch(() => {});
            return; // NÃO devolve chaves para a fila nem reagenda retry!
        }

        const isTransientNet = errMsg.includes('fetch failed') || errMsg.includes('ECONNRESET') || errMsg.includes('ETIMEDOUT');
        logAuthThrottled(sessionId, isTransientNet ? 'WARN' : 'ERROR', `Erro no lote da sessão ${sessionId}: ${errMsg}`);

        // Em caso de erro transitório, devolve as chaves para a fila de escrita para tentar novamente
        for (const [k, v] of currentWrites.entries()) {
            if (!cache.writes.has(k)) {
                cache.writes.set(k, v);
            }
        }
    } finally {
        cache.isFlushing = false;
        if (!deletedAuthSessions.has(sessionId) && cache.writes.size > 0) {
            setTimeout(() => flushToDB(sessionId), 1000);
        }
    }
};

// Exportada para limpar a memória quando o bot desconecta
export const clearSessionCache = (sessionId) => {
    const cache = sessionCaches.get(sessionId);
    if (cache?.flushTimer) clearTimeout(cache.flushTimer);
    sessionCaches.delete(sessionId);

    const critTimer = pendingCriticalTimers.get(sessionId);
    if (critTimer) clearTimeout(critTimer);
    pendingCriticalTimers.delete(sessionId);
    pendingCriticalBuffers.delete(sessionId);
};

// =============================================================================
// 🔐 CHAVES CRÍTICAS DO RATCHET SIGNAL (MessageCounterError Prevention)
// =============================================================================
// Estas chaves são usadas no handshake criptográfico do Signal Protocol.
// Se perdidas entre o set() e o flush de 500ms (ex: deploy do Render),
// a próxima conexão lança: 'Key used already or never filled' (MessageCounterError).
// A solução: persistência imediata e atômica para esses tipos específicos.
const CRITICAL_KEY_TYPES = new Set([
    'session',              // Estado do ratchet por contato — a mais crítica
    'pre-key',              // Chave pública para novos handshakes
    'sender-key',           // Grupos (Baileys v7 SignalDataTypeMap)
    'app-state-sync-key',   // Sincronização de estado do app (labels/contacts)
    'lid-mapping',          // Mapeamento LID <-> PN nativo da v7
    'identity-key',         // Identidade criptográfica v7
]);

/**
 * Grava chaves críticas do Ratchet diretamente no banco de forma atômica.
 * Chamado fire-and-forget no set() — não bloqueia o Baileys.
 * Em caso de falha, o flushToDB convencional de 500ms age como backup.
 *
 * @param {string} sessionId
 * @param {Array<{type:string, id:string, value:*}>} criticalWrites
 */
const flushCriticalToDB = async (sessionId, criticalWrites) => {
    if (deletedAuthSessions.has(sessionId)) return;

    // Coalesce: agrupa múltiplos writes do mesmo ratchet em 1 único batch a cada 150ms
    let buf = pendingCriticalBuffers.get(sessionId);
    if (!buf) {
        buf = new Map();
        pendingCriticalBuffers.set(sessionId, buf);
    }
    for (const item of criticalWrites) {
        buf.set(`${item.type}:${item.id}`, item);
    }

    if (pendingCriticalTimers.has(sessionId)) return;

    const timer = setTimeout(async () => {
        pendingCriticalTimers.delete(sessionId);
        const batchMap = pendingCriticalBuffers.get(sessionId);
        pendingCriticalBuffers.delete(sessionId);
        if (!batchMap || batchMap.size === 0 || deletedAuthSessions.has(sessionId)) return;

        try {
            const rowsToUpsert = Array.from(batchMap.values())
                .map(({ type, id, value }) => {
                    const stringified = JSON.stringify(value, BufferJSON.replacer);
                    const payload     = JSON.parse(stringified);
                    if (!isValidPayload(payload)) return null;
                    return {
                        session_id: sessionId,
                        data_type:  type,
                        key_id:     id,
                        payload:    payload,
                        updated_at: new Date()
                    };
                })
                .filter(Boolean);

            if (rowsToUpsert.length === 0) return;

            const { error } = await supabase
                .from('baileys_auth_state')
                .upsert(rowsToUpsert, {
                    onConflict:        'session_id,data_type,key_id',
                    ignoreDuplicates:  false
                });

            if (error) {
                const errMsg = error.message || '';
                // FK 23503: instância já foi deletada — silencia e limpa cache para encerrar loop definitivamente
                if (error.code === '23503' || errMsg.includes('fk_baileys_auth_instances') || errMsg.includes('foreign key constraint')) {
                    deletedAuthSessions.add(sessionId);
                    clearSessionCache(sessionId);
                    logAuthThrottled(sessionId, 'WARN', `Instância ${sessionId} não existe mais no banco (FK 23503). Flush encerrado.`);
                    return;
                }
                const isTransientNet = errMsg.includes('fetch failed') || errMsg.includes('ECONNRESET') || errMsg.includes('ETIMEDOUT');
                logAuthThrottled(
                    sessionId,
                    isTransientNet ? 'WARN' : 'ERROR',
                    `Flush crítico falhou para ${sessionId}: ${errMsg}`
                );
            }
        } catch (e) {
            const errMsg = e?.message || String(e);
            const isTransientNet = errMsg.includes('fetch failed') || errMsg.includes('ECONNRESET') || errMsg.includes('ETIMEDOUT');
            logAuthThrottled(
                sessionId,
                isTransientNet ? 'WARN' : 'ERROR',
                `Exceção no flush crítico (${sessionId}): ${errMsg}`
            );
        }
    }, 150);

    pendingCriticalTimers.set(sessionId, timer);
};

export const useSupabaseAuthState = async (sessionId) => {
    // Se a sessão foi recriada com o mesmo ID, libera da lista de deletadas
    deletedAuthSessions.delete(sessionId);
    const cache = getSessionCache(sessionId);

    const fetchCreds = async () => {
        const { data, error } = await supabase
            .from('baileys_auth_state')
            .select('payload')
            .eq('session_id', sessionId)
            .eq('data_type', 'creds')
            .eq('key_id', 'creds')
            .maybeSingle();
        
        // Falha transitória de rede/banco NÃO pode retornar null (evita initAuthCreds() sobrescrever sessão válida!)
        if (error) {
            throw new Error(`[AUTH] Erro transitório ao carregar credenciais de ${sessionId}: ${error.message}`);
        }
        if (!data?.payload) return null;
        
        const parsedCreds = fixBuffer(data.payload);
        if (!parsedCreds) {
            throw new Error(`[AUTH] Falha ao desserializar credenciais existentes de ${sessionId} (abortando para não sobrescrever com initAuthCreds).`);
        }
        return parsedCreds;
    };

    const creds = (await fetchCreds()) || initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    const missingIds = [];

                    // 1. Tenta pegar da RAM primeiro (Instantâneo, resolve o descompasso)
                    for (const id of ids) {
                        const cacheKey = `${type}::${id}`;
                        if (cache.keys.has(cacheKey)) {
                            data[id] = cache.keys.get(cacheKey);
                        } else {
                            missingIds.push(id);
                        }
                    }

                    // 2. Se não estiver na RAM (bot acabou de ligar), busca no Supabase com 1 retry rápido em erro transitório
                    if (missingIds.length > 0) {
                        for (let attempt = 1; attempt <= 2; attempt++) {
                            try {
                                const { data: dbData, error } = await supabase
                                    .from('baileys_auth_state')
                                    .select('key_id, payload')
                                    .eq('session_id', sessionId)
                                    .eq('data_type', type)
                                    .in('key_id', missingIds);

                                if (error) throw error;

                                dbData?.forEach(row => {
                                    const val = fixBuffer(row.payload, type);
                                    if (val !== null && val !== undefined) {
                                        data[row.key_id] = val;
                                        cache.keys.set(`${type}::${row.key_id}`, val); // Alimenta a RAM para o futuro
                                    }
                                });
                                break;
                            } catch (e) {
                                if (attempt === 1) {
                                    await new Promise(r => setTimeout(r, 250));
                                } else {
                                    logAuthThrottled(sessionId, 'WARN', `Falha transitória ao ler chaves (${type}) no Supabase: ${e?.message || e}`);
                                }
                            }
                        }
                    }
                    return data;
                },
                set: async (data) => {
                    // 1. Grava TUDO na memória RAM instantaneamente (O Baileys não trava)
                    const criticalBatch = [];

                    for (const type in data) {
                        for (const id in data[type]) {
                            const value    = data[type][id];
                            const cacheKey = `${type}::${id}`;
                            
                            if (value !== null && value !== undefined) {
                                cache.keys.set(cacheKey, value);
                                cache.writes.set(cacheKey, value);

                                // 🔐 Detecta chaves críticas do Ratchet Signal
                                if (CRITICAL_KEY_TYPES.has(type)) {
                                    criticalBatch.push({ type, id, value });
                                }
                            } else {
                                cache.keys.delete(cacheKey);
                                cache.writes.set(cacheKey, null); // Marca para deleção
                            }
                        }
                    }

                    // 2. 🔐 [ANTI-MessageCounterError] Persiste chaves críticas IMEDIATAMENTE
                    // Fire-and-forget: não bloqueia o Event Loop do Baileys.
                    // Se falhar, o flushToDB de 500ms atua como backup.
                    if (criticalBatch.length > 0) {
                        flushCriticalToDB(sessionId, criticalBatch).catch(() => {});
                    }

                    // 3. Aciona o gravador de fundo (só salva na nuvem a cada 500ms, sem acumular timers)
                    if (!deletedAuthSessions.has(sessionId) && !cache.isFlushing && !cache.flushTimer) {
                        cache.flushTimer = setTimeout(() => {
                            cache.flushTimer = null;
                            flushToDB(sessionId);
                        }, 500);
                    }
                }
            }
        },
        saveCreds: async () => {
            if (deletedAuthSessions.has(sessionId)) return;
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    const stringified = JSON.stringify(creds, BufferJSON.replacer);
                    const { error } = await supabase.from('baileys_auth_state').upsert({
                        session_id: sessionId,
                        data_type: 'creds',
                        key_id: 'creds',
                        payload: JSON.parse(stringified),
                        updated_at: new Date()
                    }, { onConflict: 'session_id,data_type,key_id' });
                    
                    if (error) {
                        if (error.code === '23503' || error.message?.includes('fk_baileys_auth_instances')) {
                            deletedAuthSessions.add(sessionId);
                            clearSessionCache(sessionId);
                            return;
                        }
                        throw error;
                    }
                    return;
                } catch (e) {
                    if (attempt === 1) {
                        await new Promise(r => setTimeout(r, 250));
                    } else {
                        logAuthThrottled(sessionId, 'WARN', `Falha ao salvar creds de ${sessionId}: ${e?.message || e}`);
                    }
                }
            }
        }
    };
};
