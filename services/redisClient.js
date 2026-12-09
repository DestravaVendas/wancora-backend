
import Redis from 'ioredis';
import pino from 'pino';

const logger = pino({ level: 'info' });
let redisClient;

const getRedisClient = () => {
    if (!redisClient) {
        const redisUrl = process.env.REDIS_URL;
        
        if (!redisUrl) {
            console.warn("⚠️ [REDIS] Variável REDIS_URL não definida. Funcionalidades de fila (Campanha) ficarão indisponíveis.");
            return null;
        }
        
        // Oculta senha nos logs para segurança (suporta senhas contendo ':')
        let safeUrl = 'redis://***';
        try {
            const parsed = new URL(redisUrl);
            safeUrl = `${parsed.protocol}//${parsed.username ? `${parsed.username}:***@` : ''}${parsed.host}${parsed.pathname || ''}`;
        } catch {
            safeUrl = redisUrl.replace(/:[^@]*@/, ':***@');
        }
        logger.info(`🔌 [REDIS] Conectando a: ${safeUrl}`);
        
        redisClient = new Redis(redisUrl, {
            maxRetriesPerRequest: null, // Obrigatório para BullMQ
            enableReadyCheck: false,
            // Retry Strategy mais robusta
            retryStrategy(times) {
                const delay = Math.min(times * 200, 5000);
                return delay;
            },
            reconnectOnError: (err) => {
                const targetError = "READONLY";
                if (String(err?.message || '').includes(targetError)) {
                    return true;
                }
            },
            // TLS configuration for Render (se URL for rediss://)
            tls: redisUrl.startsWith('rediss://')
                ? { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED === 'true' }
                : undefined
        });

        let lastRedisErrorLog = 0;
        redisClient.on('error', (err) => {
            // Rate-limit de 30s para evitar flood no Render quando Redis oscilar/reiniciar
            const now = Date.now();
            if (now - lastRedisErrorLog > 30000) {
                lastRedisErrorLog = now;
                const msg = err?.message || String(err);
                const level = (msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT')) ? 'CRITICAL' : 'WARN';
                console.error(`[${level}] [REDIS] Erro de conexão (Background): ${msg}`);
            }
        });

        redisClient.on('connect', () => {
            lastRedisErrorLog = 0;
            console.log('[INFO] [REDIS] Conexão estabelecida com sucesso!');
        });
    }
    return redisClient;
};

export default getRedisClient;
