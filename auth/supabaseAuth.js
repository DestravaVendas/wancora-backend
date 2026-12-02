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
            for (const item of idsToDelete) {
                try {
                    await supabase.from('baileys_auth_state')
                        .delete()
                        .eq('session_id', sessionId)
                        .eq('data_type', item.type)
                        .eq('key_id', item.id);
                } catch(e) {}
            }
        }
    } catch (e) {
        console.error(`❌ [AUTH DB] Erro no Lote da sessão ${sessionId}:`, e.message);
        
        // 🛡️ PROTEÇÃO CONTRA SESSÃO FANTASMA (vácuo)
        // Se a instância foi deletada do Supabase, ele recusa as novas chaves com erro de foreign key.
        // Se isso acontecer, matamos a sessão imediatamente na memória para não desincronizar silenciosamente.
        if (e.message && (e.message.includes('foreign key constraint') || e.message.includes('violates foreign key'))) {
            console.error(`💀 [AUTH DB] Instância ${sessionId} não existe mais no banco. Destruindo Sessão Zumbi em Memória!`);
            import('../services/baileys/connection.js')
                .then(({ killSession }) => {
                    killSession(sessionId);
                })
                .catch(err => console.error('Erro ao importar killSession:', err));
        }

        // Em caso de erro, devolve as chaves para a fila de escrita para tentar novamente
        // (apenas se não foram sobrescritas por novas escritas durante o flush)
        for (const [k, v] of currentWrites.entries()) {
            if (!cache.writes.has(k)) {
                cache.writes.set(k, v);
            }
        }
    } finally {
        cache.isFlushing = false;
        if (cache.writes.size > 0) {
            setTimeout(() => flushToDB(sessionId), 500);
        }
    }
};

// Exportada para limpar a memória quando o bot desconecta
export const clearSessionCache = (sessionId) => {
    sessionCaches.delete(sessionId);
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
    try {
        const rowsToUpsert = criticalWrites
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
            // Não lança — o flushToDB de 500ms age como backup
            console.error(`❌ [AUTH CRITICAL] Flush crítico falhou para ${sessionId}:`, error.message);
        }
    } catch (e) {
        console.error(`❌ [AUTH CRITICAL] Exceção no flush crítico (${sessionId}):`, e.message);
    }
};

export const useSupabaseAuthState = async (sessionId) => {
    const cache = getSessionCache(sessionId);

    const fetchCreds = async () => {
        try {
            const { data, error } = await supabase
                .from('baileys_auth_state')
                .select('payload')
                .eq('session_id', sessionId)
                .eq('data_type', 'creds')
                .eq('key_id', 'creds')
                .maybeSingle();
            
            if (error) throw error;
            if (!data?.payload) return null;
            
            return fixBuffer(data.payload);
        } catch (e) {
            return null;
        }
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

                    // 2. Se não estiver na RAM (bot acabou de ligar), busca no Supabase
                    if (missingIds.length > 0) {
                        try {
                            const { data: dbData } = await supabase
                                .from('baileys_auth_state')
                                .select('key_id, payload')
                                .eq('session_id', sessionId)
                                .eq('data_type', type)
                                .in('key_id', missingIds);

                            dbData?.forEach(row => {
                                const val = fixBuffer(row.payload, type);
                                if (val !== null && val !== undefined) {
                                    data[row.key_id] = val;
                                    cache.keys.set(`${type}::${row.key_id}`, val); // Alimenta a RAM para o futuro
                                }
                            });
                        } catch (e) {}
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

                    // 3. Aciona o gravador de fundo (só salva na nuvem a cada 500ms)
                    if (!cache.isFlushing) {
                        setTimeout(() => flushToDB(sessionId), 500);
                    }
                }
            }
        },
        saveCreds: async () => {
            try {
                const stringified = JSON.stringify(creds, BufferJSON.replacer);
                const { error } = await supabase.from('baileys_auth_state').upsert({
                    session_id: sessionId,
                    data_type: 'creds',
                    key_id: 'creds',
                    payload: JSON.parse(stringified),
                    updated_at: new Date()
                }, { onConflict: 'session_id,data_type,key_id' });
                
                if (error) throw error;
                // console.log(`[AUTH] Creds salvas para ${sessionId}`);
            } catch (e) {
                console.error(`❌ [AUTH] Erro ao salvar creds para ${sessionId}:`, e.message);
            }
        }
    };
};
