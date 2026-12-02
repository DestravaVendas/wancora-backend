import { createClient } from '@supabase/supabase-js';
import getRedisClient from '../services/redisClient.js';
import { auditCompanyFlows } from '../services/flow/orchestratorService.js';
import { Logger } from '../utils/logger.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const AUDIT_INTERVAL_MS = 6 * 60 * 60 * 1000; // A cada 6 horas
const LOCK_KEY = 'lock:orchestrator_audit_worker';
const LOCK_TTL_SEC = 600;

const runGlobalAudit = async () => {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        const locked = await redis.set(LOCK_KEY, '1', 'EX', LOCK_TTL_SEC, 'NX');
        if (!locked) return;
    }

    try {
        const { data: activeFlows } = await supabase
            .from('campaign_flows')
            .select('company_id')
            .eq('orchestrator_enabled', true)
            .in('status', ['active', 'paused']);

        const companyIds = Array.from(new Set((activeFlows || []).map(f => f.company_id).filter(Boolean)));
        for (const cid of companyIds) {
            try {
                await auditCompanyFlows(cid, { notifyWhatsApp: true });
            } catch (err) {
                Logger.error('orchestrator', `Falha na auditoria da empresa ${cid}`, { error: err.message }, cid);
            }
        }
    } catch (e) {
        Logger.error('orchestrator', 'Erro global no Orchestrator Worker', { error: e.message });
    }
};

export const startOrchestratorWorker = () => {
    console.log('🧠 [ORCHESTRATOR WORKER] IA Orquestradora & Supervisora iniciada (auditoria a cada 6h).');
    setInterval(runGlobalAudit, AUDIT_INTERVAL_MS).unref();
};
