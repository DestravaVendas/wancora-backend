
import makeWASocket, { 
    DisconnectReason, 
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    Browsers,
    isJidBroadcast,
    proto
} from 'baileys';
import { useSupabaseAuthState, clearSessionCache } from '../../auth/supabaseAuth.js';
import { setupListeners } from './listener.js';
import { deleteSessionData, updateInstanceStatus, normalizeJid } from '../crm/sync.js';
import { createClient } from "@supabase/supabase-js";
import getRedisClient from '../redisClient.js'; 
import pino from 'pino';
import crypto from 'crypto';
import { Logger } from '../../utils/logger.js'; 
import { resetHistoryState } from './handlers/historyHandler.js'; // Import Vital
import { handleGroupsUpsert, hydrateGroupProfilePics } from './handlers/groupHandler.js';
import { triggerSessionRecovery } from '../../workers/recoveryWorker.js';

const INSTANCE_ID = crypto.randomUUID(); // Único por processo/container (evita colisão PID 1 no Render/Docker)

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

export const sessions = new Map();
const retries = new Map();
// 🔴 [ANTI-BAN] Sessões encerradas por logout (401/403 - loggedOut).
// O Watchdog NUNCA deve tentar reviver uma sessão neste Set (Hard Rule §12.3).
const bannedSessions = new Set();
const sessionLocks = new Map(); // 🛡️ [LOCK] Heartbeats das travas
const pairingCache = new Map(); // 🛡️ [PAIRING] Cache curto para evitar regeneração em loop (TTL 45s)
const pairingInFlight = new Map(); // 🛡️ [PAIRING] Evita chamadas concorrentes duplicadas ao Baileys

const BOOT_DELAY = 12000; // 12s para garantir que instâncias antigas do Render encerrem via SIGTERM

const logger = pino({ level: 'fatal' });

// 🛡️ [LOCK] Funções de Gerenciamento de Travas de Sessão (Evita Duplicidade)
const acquireLock = async (sessionId) => {
    const redis = getRedisClient();
    if (!redis) return true; // Se não tem redis, ignora (risco de duplicidade)
    const lockKey = `lock:session:${sessionId}`;
    // Tenta adquirir a trava por 45 segundos usando o INSTANCE_ID único do container
    const acquired = await redis.set(lockKey, INSTANCE_ID, 'NX', 'PX', 45000);
    return acquired === 'OK';
};

const renewLock = async (sessionId) => {
    const redis = getRedisClient();
    if (!redis) return;
    const lockKey = `lock:session:${sessionId}`;
    await redis.pexpire(lockKey, 45000);
};

const releaseLock = async (sessionId) => {
    const redis = getRedisClient();
    if (!redis) return;
    const lockKey = `lock:session:${sessionId}`;
    const current = await redis.get(lockKey);
    if (current === INSTANCE_ID) {
        await redis.del(lockKey);
    }
};

const subscribeToRecentChats = async (sock, companyId) => {
    try {
        const { data: recent } = await supabase
            .from('contacts')
            .select('jid')
            .eq('company_id', companyId)
            .eq('is_ignored', false)
            .order('last_message_at', { ascending: false })
            .limit(20);

        if (recent && recent.length > 0) {
            for (const contact of recent) {
                if (contact.jid.includes('@s.whatsapp.net')) {
                    await sock.presenceSubscribe(contact.jid);
                    await new Promise(r => setTimeout(r, 100));
                }
            }
        }
    } catch (e) {
        Logger.warn('baileys', `Falha ao inscrever presença`, { error: e.message }, companyId);
    }
};

const checkIsBusiness = async (sock) => {
    try {
        const myJid = normalizeJid(sock.user?.id);
        if(!myJid) return false;
        const bizProfile = await sock.getBusinessProfile(myJid);
        return !!bizProfile;
    } catch (e) {
        return false;
    }
};

export const killSession = async (sessionId, { keepLock = false } = {}) => {
    if (sessions.has(sessionId)) {
        console.log(`💀 [CONNECTION] Matando sessão ${sessionId} (Hard Kill)...`);
        
        // Limpa o Heartbeat do Lock (preserva o lock se chamado durante startSession recém-adquirido)
        if (!keepLock) {
            if (sessionLocks.has(sessionId)) {
                clearInterval(sessionLocks.get(sessionId));
                sessionLocks.delete(sessionId);
            }
            await releaseLock(sessionId);
        }

        const session = sessions.get(sessionId);
        try {
            // Remove TODOS os listeners do Baileys (evita memory leak)
            if (session.sock && session.sock.ev) {
                if (typeof session.sock.ev.removeAllListeners === 'function') {
                    session.sock.ev.removeAllListeners();
                }
            }
            
            // Encerra socket de forma segura
            session.sock.end(undefined);
            
            // Limpeza de WebSocket de baixo nível (Defensiva)
            if (session.sock.ws) {
                if (typeof session.sock.ws.removeAllListeners === 'function') {
                    session.sock.ws.removeAllListeners();
                }
                
                if (typeof session.sock.ws.terminate === 'function') {
                    session.sock.ws.terminate();
                } else if (typeof session.sock.ws.close === 'function') {
                    session.sock.ws.close();
                }
            }
        } catch (e) {
            console.error(`Erro ao matar sessão: ${e.message}`);
        }
        sessions.delete(sessionId);
        clearSessionCache(sessionId); // 🔥 LIMPA A MEMÓRIA RAM 
        // Limpa cache de histórico para evitar dados parciais na reconexão
        resetHistoryState(sessionId);
    }
};

// [NOVO] Monitoramento de Performance e Watchdog de Sessões (Auto-Reconexão Resiliente)
setInterval(async () => {
    const activeSessions = sessions.size;
    const redis = getRedisClient();
    const redisStatus = redis ? redis.status : 'not_configured';

    try {
        // Busca sessões para monitorar quedas, zumbis e reconexões pendentes
        const { data: dbSessions } = await supabase
            .from('instances')
            .select('session_id, company_id, status, updated_at')
            .in('status', ['connected', 'connecting', 'qrcode', 'disconnected']);

        if (dbSessions) {
            const now = Date.now();
            for (const dbSess of dbSessions) {
                const inMemory = sessions.get(dbSess.session_id);
                const lastUpdate = new Date(dbSess.updated_at).getTime();

                // 🔴 [BLOQUEIO ANTI-BAN] Sessões banidas (401/403 - loggedOut) NUNCA são restauradas (Hard Rule §12.3)
                if (bannedSessions.has(dbSess.session_id)) {
                    continue;
                }

                // 1. ZUMBI: Está no banco como conectado mas não está na memória do Node
                if (!inMemory && dbSess.status === 'connected') {
                    if (!retries.has(dbSess.session_id)) {
                        console.warn(`🧟 [WATCHDOG] Detectada Sessão Zumbi: ${dbSess.session_id}. Restaurando...`);
                        startSession(dbSess.session_id, dbSess.company_id).catch(() => {});
                    }
                    continue;
                }

                // 2. SOCKET MORTO EM MEMÓRIA: Está no Map mas WebSocket fechou silenciosamente sem evento close
                if (inMemory && dbSess.status === 'connected' && inMemory.sock?.ws && inMemory.sock.ws.isOpen === false && !inMemory.sock.ws.isConnecting) {
                    if (!retries.has(dbSess.session_id)) {
                        console.warn(`🔌 [WATCHDOG] Socket morto detectado em memória para ${dbSess.session_id}. Reconectando...`);
                        await killSession(dbSess.session_id);
                        startSession(dbSess.session_id, dbSess.company_id).catch(() => {});
                    }
                    continue;
                }

                // 3. TRAVADA: 'connecting' > 4 min ou 'qrcode' > 10 min sem atualização
                const stuckThresholdMs = dbSess.status === 'connecting' ? 240000 : 600000;
                if (['connecting', 'qrcode'].includes(dbSess.status) && (now - lastUpdate > stuckThresholdMs)) {
                    console.warn(`⏳ [WATCHDOG] Sessão ${dbSess.session_id} travada em '${dbSess.status}'. Forçando reinício.`);
                    await killSession(dbSess.session_id);
                    startSession(dbSess.session_id, dbSess.company_id).catch(() => {});
                    continue;
                }

                // 4. DESCONECTADA RECUPERÁVEL: Caiu por rede/timeout (>90s atrás) mas ainda tem credenciais válidas (NÃO é 401/403)
                if (!inMemory && dbSess.status === 'disconnected' && !retries.has(dbSess.session_id) && (now - lastUpdate > 90000)) {
                    const { data: credsRow } = await supabase
                        .from('baileys_auth_state')
                        .select('payload')
                        .eq('session_id', dbSess.session_id)
                        .eq('data_type', 'creds')
                        .maybeSingle();

                    if (credsRow?.payload?.registered === true) {
                        console.warn(`♻️ [WATCHDOG] Sessão ${dbSess.session_id} caiu mas ainda possui credenciais válidas. Tentando reconexão automática...`);
                        startSession(dbSess.session_id, dbSess.company_id).catch(() => {});
                    }
                    continue;
                }

                // 5. DESINCRONIZADO: Está ativa e aberta na memória mas no banco diz que está desconectado
                if (inMemory && inMemory.sock?.ws?.isOpen && dbSess.status === 'disconnected') {
                    console.warn(`⚠️ [WATCHDOG] Sessão ${dbSess.session_id} ativa em memória mas 'disconnected' no banco. Sincronizando...`);
                    updateInstanceStatus(dbSess.session_id, dbSess.company_id, { status: 'connected' }).catch(() => {});
                }
            }
        }
    } catch (e) {
        console.error(`❌ [WATCHDOG] Erro ao verificar sessões:`, e.message);
    }

    if (activeSessions > 0) {
        if (activeSessions > 15 && redisStatus !== 'ready') {
            Logger.warn('baileys', `Carga alta (${activeSessions} sessões) sem Redis! Risco de instabilidade.`, { redisStatus });
        }
    }
}, 45000); // A cada 45 segundos

export const startSession = async (sessionId, companyId) => {
    const existing = sessions.get(sessionId);
    if (existing && existing.sock?.ws?.isOpen) {
        console.log(`⚡ [CONNECTION] Sessão ${sessionId} já está online. Ignorando restart.`);
        return existing.sock;
    }

    // 🛡️ [LOCK] Tenta adquirir a trava antes de iniciar
    const locked = await acquireLock(sessionId);
    if (!locked) {
        console.warn(`🚫 [CONNECTION] Sessão ${sessionId} já está ativa em outra instância. Abortando.`);
        return null;
    }

    await killSession(sessionId, { keepLock: true });
    await new Promise(r => setTimeout(r, 1000));

    try {
        const { state, saveCreds } = await useSupabaseAuthState(sessionId);
        let version;
        try {
            const latest = await fetchLatestBaileysVersion();
            version = latest?.version;
        } catch {
            version = undefined; // Usa versão padrão embutida do Baileys v7
        }
        const redis = getRedisClient();

        console.log(`🔌 [CONNECTION] Iniciando sessão ${sessionId} (Baileys v7 | WA v${version ? version.join('.') : 'default'})`);

        const sock = makeWASocket({
            ...(version ? { version } : {}),
            logger,
            auth: {
                creds: state.creds,
                // PERFORMANCE: Envolve as chaves em um cache de memória para reduzir I/O (§2.1)
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            // RESILIÊNCIA: Gerenciamento automático de sessões Signal degradadas pelo Baileys (§10.1)
            enableAutoSessionRecreation: true,
            msgRetryCounterCache: redis ? {
                get: async (key) => {
                    const start = Date.now();
                    const result = await redis.get(`retry:${sessionId}:${key}`);
                    const duration = Date.now() - start;
                    if (duration > 100) {
                        console.warn(`⚠️ [PERF] Redis GET lento: ${duration}ms para chave ${key}`);
                    }
                    return result !== null && result !== undefined ? parseInt(result, 10) : undefined;
                },
                set: async (key, value) => {
                    await redis.set(`retry:${sessionId}:${key}`, value, 'EX', 60 * 60 * 24); 
                },
                del: async (key) => {
                    await redis.del(`retry:${sessionId}:${key}`);
                },
                flushAll: async () => {}
            } : undefined,
            // ANTI-BAN & BAILEYS v7 OFICIAL: Assinatura limpa (elimina status "Pendente" no celular)
            browser: Browsers.macOS('Chrome'),
            // REALTIME PURO: Desliga 100% o download de histórico antigo na origem (Baileys v7 transita direto para Online)
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            // ANTI-BAN: Comportamento humano — aparece online ao conectar (§2.1)
            markOnlineOnConnect: true,
            generateHighQualityLinkPreview: true,
            defaultQueryTimeoutMs: 90000, 
            // RESILIÊNCIA: Timeout de conexão para ambientes de nuvem (§2.1)
            connectTimeoutMs: 60000,
            retryRequestDelayMs: 2500,
            keepAliveIntervalMs: 30000, 
            shouldIgnoreJid: (jid) => isJidBroadcast(jid) || jid.includes('newsletter') || jid.includes('status@broadcast'),
            
            getMessage: async (key) => {
                if (!key.id) return null;
                try {
                    const { data: msg } = await supabase
                        .from('messages')
                        .select('content, message_type, media_url')
                        .eq('whatsapp_id', key.id)
                        .eq('company_id', companyId)
                        .maybeSingle();

                    if (!msg) return null;

                    let messagePayload = {};
                    
                    if (msg.message_type === 'text') {
                        messagePayload = { conversation: msg.content };
                    } else if (msg.message_type === 'image') {
                        messagePayload = { imageMessage: { caption: msg.content, url: msg.media_url } };
                    } else if (msg.message_type === 'poll') {
                         try {
                            const pollContent = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content;
                            const options = (pollContent.options || []).map(opt => ({ 
                                optionName: typeof opt === 'string' ? opt : (opt.optionName || 'Opção') 
                            }));
                            messagePayload = {
                                pollCreationMessageV3: {
                                    name: pollContent.name || 'Enquete',
                                    options: options,
                                    selectableOptionsCount: Number(pollContent.selectableOptionsCount) || 1
                                },
                                ...(pollContent.messageSecret ? {
                                    messageContextInfo: {
                                        messageSecret: Buffer.from(pollContent.messageSecret, 'base64')
                                    }
                                } : {})
                            };
                        } catch (e) {}
                    } else {
                        messagePayload = { conversation: msg.content || '' };
                    }

                    return proto.Message.fromObject(messagePayload);
                } catch (e) {
                    return null;
                }
            }
        });

        sessions.set(sessionId, { sock, companyId });

        // 🛡️ [HEARTBEAT] Mantém a trava ativa enquanto a sessão existir
        const lockInterval = setInterval(() => renewLock(sessionId), 20000);
        sessionLocks.set(sessionId, lockInterval);

        setupListeners({ sock, sessionId, companyId });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (connection === 'close') {
                const error = lastDisconnect?.error;
                const statusCode = error?.output?.statusCode;
                const errorMsg = error?.message || '';

                console.log(`❌ [DESCONECTADO] ${sessionId}. Code: ${statusCode}. Msg: ${errorMsg}`);

                resetHistoryState(sessionId);

                const isCryptoError = errorMsg.includes('authenticate data') || errorMsg.includes('Signal') || errorMsg.includes('Bad MAC');
                const isConflict = errorMsg.includes('Stream Errored (conflict)') || statusCode === 440 || statusCode === 515 || statusCode === 428;
                const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 403;

                // [REPARO] Se for erro de criptografia mas não for logout real, tentamos apenas reconectar
                // Deletar a sessão (deleteSession) obriga o usuário a ler o QR Code de novo.
                if (isLoggedOut) {
                    Logger.fatal('baileys', `Sessão encerrada permanentemente (Logout — 401/403). Protegendo IP contra reconexão.`, { sessionId, statusCode, error: errorMsg }, companyId);
                    // 🔴 [ANTI-BAN] Marca como banida ANTES de deletar para bloquear o Watchdog (Hard Rule §12.3)
                    bannedSessions.add(sessionId);
                    retries.delete(sessionId); // Zera retries para não tentar reconectar
                    await killSession(sessionId);
                    await deleteSessionData(sessionId, companyId);
                    return; 
                }

                if (isCryptoError && !isConflict) {
                    Logger.error('baileys', `Erro de Criptografia (Bad MAC/Signal). Tentando reparar...`, { sessionId, error: errorMsg }, companyId);
                    await killSession(sessionId);
                    handleReconnect(sessionId, companyId, 5000);
                    return;
                }

                if (isConflict) {
                     const isShortJitter = statusCode === 515 || statusCode === 428;
                     const jitter = isShortJitter 
                        ? Math.floor(Math.random() * (10000 - 5000 + 1) + 5000) 
                        : Math.floor(Math.random() * (30000 - 15000 + 1) + 15000); 
                     
                     Logger.warn('baileys', `Conflito/Erro de Stream (${statusCode}). Jitter: ${jitter}ms.`, { sessionId }, companyId);
                     
                     await killSession(sessionId); 
                     handleReconnect(sessionId, companyId, jitter); 
                     return;
                }

                // FIX: Sempre libera a trava em memória e Redis antes de tentar reconectar
                await killSession(sessionId);
                handleReconnect(sessionId, companyId, 0);
            }

            if (qr) {
                await updateInstanceStatus(sessionId, companyId, { 
                    status: 'qrcode', 
                    qrcode_url: qr,
                    sync_status: 'waiting',
                    sync_percent: 0
                });
            }

            if (connection === 'open') {
                console.log(`✅ [CONECTADO] Sessão ${sessionId} online!`);
                retries.delete(sessionId);
                bannedSessions.delete(sessionId); // Libera do bloqueio anti-ban após nova autenticação bem-sucedida
                pairingCache.delete(sessionId);
                pairingInFlight.delete(sessionId);
                
                const isBiz = await checkIsBusiness(sock);
                
                const { data: prev } = await supabase
                    .from('instances')
                    .select('sync_status, name')
                    .eq('session_id', sessionId)
                    .single();

                const updatePayload = {
                    status: 'connected',
                    qrcode_url: null,
                    profile_pic_url: sock.user?.imgUrl || null,
                    is_business_account: isBiz
                };

                if (!prev?.name || prev.name.trim() === '') {
                    updatePayload.name = sock.user?.name || sock.user?.verifiedName || null;
                }

                // Inicia conectado e sincroniza grupos + nomes + fotos completos antes de marcar 100%
                updatePayload.sync_status = 'syncing';
                updatePayload.sync_percent = 25;

                await updateInstanceStatus(sessionId, companyId, updatePayload);

                // Carrega Grupos e Comunidades COMPLETOS (nomes em bulk + fotos em pool de 4) logo no login!
                const runGroupsFullSync = async (passLabel, isInitialPass = false) => {
                    if (!sock?.ws?.isOpen) return;
                    try {
                        let groupsMap = await sock.groupFetchAllParticipating();
                        let groupsList = Object.values(groupsMap || {});

                        // Se no 1º segundo ainda veio vazio (handshake recém-aberto), tenta 1x após 3s
                        if (isInitialPass && groupsList.length === 0 && sock?.ws?.isOpen) {
                            await new Promise(r => setTimeout(r, 3000));
                            groupsMap = await sock.groupFetchAllParticipating().catch(() => ({}));
                            groupsList = Object.values(groupsMap || {});
                        }

                        if (groupsList.length > 0) {
                            await handleGroupsUpsert(groupsList, companyId);
                            console.log(`👥 [GROUPS ${passLabel}] ${groupsList.length} grupos/comunidades sincronizados em bulk para ${sessionId}.`);

                            if (isInitialPass) {
                                await updateInstanceStatus(sessionId, companyId, { sync_status: 'syncing', sync_percent: 55 });
                            }

                            await hydrateGroupProfilePics(sock, groupsList, companyId, sessionId, {
                                blockingLimit: isInitialPass ? 60 : 0,
                                onProgress: isInitialPass
                                    ? (ratio) => updateInstanceStatus(sessionId, companyId, {
                                        sync_status: 'syncing',
                                        sync_percent: Math.min(95, 55 + Math.round(ratio * 40))
                                    })
                                    : null
                            });
                        }
                    } catch (e) {
                        Logger.warn('baileys', `Falha ao buscar grupos/comunidades no boot (${passLabel})`, { error: e.message }, companyId);
                    } finally {
                        if (isInitialPass) {
                            await updateInstanceStatus(sessionId, companyId, { sync_status: 'completed', sync_percent: 100 });
                        }
                    }
                };

                // Executa a sincronização inicial completa imediatamente (não bloqueia o Event Loop)
                runGroupsFullSync('BOOT', true).catch(() => {});
                // 2ª passagem silenciosa aos 25s para capturar grupos extras entregues tardiamente pela Meta
                setTimeout(() => runGroupsFullSync('PASS-2', false), 25000);

                setTimeout(() => subscribeToRecentChats(sock, companyId), 8000);

                // 🛡️ [ANTI-VÁCUO PÓS-RECONEXÃO] Varre conversas recentes sem resposta 15s após conectar
                // Garante que nenhum lead que mandou mensagem enquanto o WhatsApp caiu fique no vácuo
                setTimeout(() => {
                    triggerSessionRecovery(sessionId, companyId).catch(() => {});
                }, 15000);
            }
        });

        sock.ev.on('creds.update', saveCreds);

        return sock;

    } catch (error) {
        Logger.fatal('baileys', `Falha crítica ao iniciar sessão`, { sessionId, error: error.message, stack: error.stack }, companyId);
        await releaseLock(sessionId).catch(() => {});
        handleReconnect(sessionId, companyId, 5000);
    }
};

const handleReconnect = (sessionId, companyId, extraDelay = 0) => {
    const attempt = (retries.get(sessionId) || 0) + 1;
    
    if (attempt > 20) {
        Logger.error('baileys', `Limite de tentativas de reconexão excedido. Parando.`, { sessionId }, companyId);
        retries.delete(sessionId);
        updateInstanceStatus(sessionId, companyId, { status: 'disconnected' });
        return;
    }

    retries.set(sessionId, attempt);
    const delayMs = Math.min(Math.pow(2, attempt) * 1000, 60000) + extraDelay;
    
    console.log(`♻️ [RETRY] Reconectando ${sessionId} em ${delayMs}ms (Tentativa ${attempt})...`);
    setTimeout(() => startSession(sessionId, companyId), delayMs);
};

export const generatePairingCode = async (sessionId, phone, force = false) => {
    const session = sessions.get(sessionId);
    if (!session || !session.sock) throw new Error("Sessão não iniciada. Ligue a instância primeiro.");

    if (session.sock.authState?.creds?.registered) {
        throw new Error("Esta instância já está autenticada.");
    }
    
    // Baileys exige que o telefone venha limpo, apenas código do país + numero
    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    if (cleanPhone.length < 10) {
        throw new Error("Número de telefone inválido. Informe com DDI e DDD (ex: 5567993215133).");
    }

    const now = Date.now();
    const cached = pairingCache.get(sessionId);
    if (!force && cached && cached.phone === cleanPhone && cached.expiresAt > now) {
        return cached.code;
    }

    const inFlightKey = `${sessionId}:${cleanPhone}`;
    if (pairingInFlight.has(inFlightKey)) {
        return pairingInFlight.get(inFlightKey);
    }

    const requestPromise = (async () => {
        try {
            const code = await session.sock.requestPairingCode(cleanPhone);
            pairingCache.set(sessionId, {
                phone: cleanPhone,
                code,
                expiresAt: Date.now() + 45000 // 45s de proteção contra loops de polling
            });
            return code;
        } catch (e) {
            throw new Error(`Erro Baileys ao solicitar código: ${e.message}`);
        } finally {
            pairingInFlight.delete(inFlightKey);
        }
    })();

    pairingInFlight.set(inFlightKey, requestPromise);
    return requestPromise;
};

/**
 * Encerra todas as sessões ativas (Graceful Shutdown)
 */
export const shutdownAllSessions = async () => {
    Logger.info('baileys', `🛑 [SHUTDOWN] Encerrando ${sessions.size} sessões ativas para evitar conflitos de deploy...`);
    const activeSessions = Array.from(sessions.keys());
    
    for (const sessionId of activeSessions) {
        try {
            await killSession(sessionId);
            Logger.info('baileys', `Sessão encerrada: ${sessionId}`);
        } catch (e) {
            Logger.error('baileys', `Erro ao encerrar sessão: ${sessionId}`, { error: e.message });
        }
    }
    
    sessions.clear();
    retries.clear();
};

export const deleteSession = async (sessionId, companyId) => {
    await killSession(sessionId);
    retries.delete(sessionId); 
    await deleteSessionData(sessionId, companyId);
};
