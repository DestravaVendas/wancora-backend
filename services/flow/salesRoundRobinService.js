import { createClient } from '@supabase/supabase-js';
import getRedisClient from '../redisClient.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const isSellerOnDuty = (scheduleHours) => {
    if (!scheduleHours || scheduleHours.enabled !== true) return true;
    const days = Array.isArray(scheduleHours.days) && scheduleHours.days.length > 0
        ? scheduleHours.days
        : [1, 2, 3, 4, 5];
    const tz = scheduleHours.timezone || 'America/Sao_Paulo';

    try {
        const now = new Date();
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            weekday: 'short',
            hour: 'numeric',
            minute: 'numeric',
            hour12: false
        }).formatToParts(now);

        const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const curDay = dayMap[parts.find(p => p.type === 'weekday')?.value] ?? now.getDay();
        if (!days.includes(curDay)) return false;

        const rawH = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
        const curMin = (rawH === 24 ? 0 : rawH) * 60 + parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
        const [sH, sM] = String(scheduleHours.start || '08:00').split(':').map(n => parseInt(n, 10) || 0);
        const [eH, eM] = String(scheduleHours.end || '18:00').split(':').map(n => parseInt(n, 10) || 0);
        return curMin >= (sH * 60 + sM) && curMin < (eH * 60 + eM);
    } catch {
        return true;
    }
};

/**
 * Seleciona o próximo vendedor de forma justa e atômica (Redis INCR + peso + limite diário + plantão).
 * Suporta tanto pool persistido no Supabase quanto lista `inlineMembers` direto no nó.
 */
export const pickNextSeller = async ({ companyId, poolId = null, inlineMembers = [], nodeId = 'inline' }) => {
    const todayStr = new Date().toISOString().slice(0, 10);
    let strategy = 'round_robin';
    let dossierTemplate = null;
    let members = [];
    let isPersistedPool = false;

    if (poolId) {
        const [{ data: pool }, { data: dbMembers }] = await Promise.all([
            supabase.from('sales_round_robin_pools').select('*').eq('id', poolId).eq('company_id', companyId).maybeSingle(),
            supabase.from('sales_round_robin_members')
                .select('*')
                .eq('pool_id', poolId)
                .eq('company_id', companyId)
                .eq('is_active', true)
                .order('position', { ascending: true })
        ]);

        if (pool) {
            strategy = pool.strategy || 'round_robin';
            dossierTemplate = pool.dossier_template || null;
            isPersistedPool = true;
            members = (dbMembers || []).map(m => ({
                ...m,
                assigned_today: m.last_reset_date === todayStr ? (m.assigned_today || 0) : 0
            }));
        }
    }

    if (members.length === 0 && Array.isArray(inlineMembers) && inlineMembers.length > 0) {
        members = inlineMembers
            .map((m, idx) => ({
                id: `inline_${idx}`,
                name: m.name || `Vendedor ${idx + 1}`,
                phone: String(m.phone || '').replace(/\D/g, ''),
                user_id: m.user_id || null,
                weight: Math.max(1, Number(m.weight || 1)),
                daily_limit: Math.max(1, Number(m.daily_limit || 100)),
                assigned_today: 0,
                schedule_hours: m.schedule_hours || { enabled: false },
                is_active: true
            }))
            .filter(m => m.phone.length >= 10);
    }

    if (members.length === 0) return null;

    // Filtra por plantão e limite diário; se ninguém elegível, faz fallback para menor carga ativa
    let eligible = members.filter(m => isSellerOnDuty(m.schedule_hours) && (m.assigned_today < m.daily_limit));
    if (eligible.length === 0) {
        eligible = [...members].sort((a, b) => (a.assigned_today || 0) - (b.assigned_today || 0));
    }

    let chosen = null;

    if (strategy === 'least_assigned') {
        chosen = [...eligible].sort((a, b) => (a.assigned_today || 0) - (b.assigned_today || 0))[0];
    } else {
        // Expande lista conforme peso (para strategy === 'weighted', ou peso 1 em 'round_robin')
        const slots = [];
        for (const m of eligible) {
            const w = strategy === 'weighted' ? Math.max(1, Math.min(10, Number(m.weight || 1))) : 1;
            for (let i = 0; i < w; i++) slots.push(m);
        }

        const redis = getRedisClient();
        const counterKey = `rr:idx:${companyId}:${poolId || nodeId}`;
        let idx = 0;
        if (redis && redis.status === 'ready') {
            idx = (await redis.incr(counterKey)) - 1;
        } else {
            idx = Math.floor(Date.now() / 1000);
        }
        chosen = slots[idx % slots.length];
    }

    if (chosen && isPersistedPool && chosen.id && !String(chosen.id).startsWith('inline_')) {
        await supabase
            .from('sales_round_robin_members')
            .update({
                assigned_today: (chosen.assigned_today || 0) + 1,
                last_reset_date: todayStr,
                last_assigned_at: new Date()
            })
            .eq('id', chosen.id)
            .eq('company_id', companyId)
            .then(() => {})
            .catch(() => {});
    }

    return {
        member: chosen,
        dossierTemplate
    };
};
