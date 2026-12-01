
import { Queue } from 'bullmq';
import IORedis from 'ioredis';

const createRedisConnection = () => {
    const url = process.env.REDIS_URL;
    if (!url) return null;
    const opts = { maxRetriesPerRequest: null };
    if (url.startsWith('rediss://')) {
        opts.tls = { rejectUnauthorized: false };
    }
    const conn = new IORedis(url, opts);
    conn.on('connect', () => console.log('✅ [REDIS] Conectado para fila de campanhas.'));
    conn.on('error', (err) => console.error('❌ [REDIS] Erro na conexão da fila:', err.message));
    return conn;
};

const connection = createRedisConnection();

export const campaignQueue = connection
    ? new Queue('campaign-sender', { connection })
    : {
        addBulk: async () => { throw new Error('REDIS_URL não configurada para fila de campanhas.'); },
        add: async () => { throw new Error('REDIS_URL não configurada para fila de campanhas.'); }
    };
