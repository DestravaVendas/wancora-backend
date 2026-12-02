
import { RateLimiterRedis, RateLimiterMemory } from 'rate-limiter-flexible';
import getRedisClient from '../services/redisClient.js';

// Configurações Base
const MAX_REQUESTS_PER_MINUTE = 200; 
const BASE_BLOCK_DURATION = 60; // 1 minuto inicial

let rateLimiter;
let redisClient;

const initLimiter = () => {
    redisClient = getRedisClient();

    if (redisClient) {
        // MODO PRODUÇÃO: Usa Redis (Persistente e Distribuído)
        console.log('🛡️ [LIMITER] Redis ativado com Punição Exponencial.');
        
        rateLimiter = new RateLimiterRedis({
            storeClient: redisClient,
            keyPrefix: 'middleware_limiter',
            points: MAX_REQUESTS_PER_MINUTE,
            duration: 60, // por 60 segundos
            blockDuration: BASE_BLOCK_DURATION,
            // Fallback real em memória caso o Redis caia momentaneamente
            insuranceLimiter: new RateLimiterMemory({
                points: MAX_REQUESTS_PER_MINUTE,
                duration: 60,
                blockDuration: BASE_BLOCK_DURATION
            })
        });
    } else {
        // MODO FALLBACK: Memória
        console.warn('⚠️ [LIMITER] Redis não disponível. Usando Memória (Sem punição progressiva).');
        rateLimiter = new RateLimiterMemory({
            points: MAX_REQUESTS_PER_MINUTE,
            duration: 60,
            blockDuration: BASE_BLOCK_DURATION
        });
    }
};

// Inicializa imediatamente
initLimiter();

/**
 * Calcula a punição baseada no número de infrações (Strikes)
 */
const calculatePenalty = async (key) => {
    if (!redisClient) return BASE_BLOCK_DURATION;

    const strikesKey = `strikes:${key}`;
    
    // Incrementa contador de infrações (Expira em 6 horas se o usuário se comportar)
    const strikes = await redisClient.incr(strikesKey);
    if (strikes === 1) await redisClient.expire(strikesKey, 60 * 60 * 6);

    // ESCALADA DE PENA (segura para escritórios em NAT — teto de 5 minutos)
    let penalty = BASE_BLOCK_DURATION; // Padrão: 60s
    let message = "Aviso: Limite excedido.";

    if (strikes === 2) {
        penalty = 60 * 2; // 2 minutos
        message = "Reincidência detectada. Bloqueio temporário de 2 minutos.";
    } else if (strikes >= 3) {
        penalty = 60 * 5; // Teto seguro: 5 minutos (evita banir escritório inteiro por 24h)
        message = "Muitas requisições repetidas. Bloqueio temporário de 5 minutos.";
    }

    // Aplica o bloqueio manualmente no Redis
    await rateLimiter.block(key, penalty);
    
    return { penalty, message, strikes };
};

export const apiLimiter = async (req, res, next) => {
    if (!rateLimiter) {
        initLimiter();
        if (!rateLimiter) return next(); 
    }

    // Chave única: Se logado usa ID, senão usa IP
    const key = req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`;

    try {
        await rateLimiter.consume(key);
        next();
    } catch (rejRes) {
        // Se for erro inesperado de infraestrutura (não RateLimiterRes), fail-open para não derrubar API
        if (rejRes instanceof Error) {
            console.error("⚠️ [LIMITER] Erro interno no rate limiter:", rejRes.message);
            return next();
        }

        // --- BLOQUEIO ACIONADO ---
        let retrySecs = Math.max(1, Math.round((rejRes?.msBeforeNext || 60000) / 1000));
        let warningMsg = "Muitas requisições. Aguarde alguns segundos.";

        // Só incrementa strike se acabou de estourar o limite (remainingPoints === 0 e consumedPoints === MAX + 1)
        // Evita escalar strikes por retentativas automáticas enquanto o IP já está bloqueado
        if (redisClient && rejRes?.consumedPoints === MAX_REQUESTS_PER_MINUTE + 1) {
             try {
                const { penalty, message } = await calculatePenalty(key);
                retrySecs = penalty;
                warningMsg = message;
                console.warn(`🛡️ [RATE LIMIT] Alvo: ${key} | Tempo: ${penalty}s | Motivo: ${message}`);
             } catch (err) {
                 console.error("Erro ao calcular penalidade:", err);
             }
        }

        res.set('Retry-After', String(retrySecs));
        return res.status(429).json({
            error: "Limite de Requisições Excedido (429)",
            message: warningMsg,
            details: `Sua conexão foi temporariamente bloqueada por segurança. Tente novamente em ${retrySecs} segundos.`,
            retryAfter: retrySecs
        });
    }
};
