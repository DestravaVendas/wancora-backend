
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
    let lastQueueRedisErrLog = 0;
    conn.on('connect', () => {
        lastQueueRedisErrLog = 0;
        console.log('[INFO] [REDIS] Conectado para fila de campanhas.');
    });
    conn.on('error', (err) => {
        const now = Date.now();
        if (now - lastQueueRedisErrLog > 30000) {
            lastQueueRedisErrLog = now;
            console.error(`[CRITICAL] [REDIS CAMPAIGN QUEUE] Erro na conexão da fila: ${err?.message || err}`);
        }
    });
    return conn;
};

const connection = createRedisConnection();

export const campaignQueue = connection
    ? new Queue('campaign-sender', { connection })
    : {
        addBulk: async () => { throw new Error('REDIS_URL não configurada para fila de campanhas.'); },
        add: async () => { throw new Error('REDIS_URL não configurada para fila de campanhas.'); }
    };

if (connection && typeof campaignQueue.on === 'function') {
    let lastCampaignQueueErr = 0;
    campaignQueue.on('error', (err) => {
        const now = Date.now();
        if (now - lastCampaignQueueErr > 30000) {
            lastCampaignQueueErr = now;
            console.error(`[CRITICAL] [CAMPAIGN QUEUE] Erro na fila: ${err?.message || err}`);
        }
    });
}
