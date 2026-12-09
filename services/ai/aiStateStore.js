import { createClient } from '@supabase/supabase-js';
import getRedisClient from '../redisClient.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// TTLs padrão (segundos)
const SENT_ID_TTL_SEC = 600;                                                          // 10 min (anti-eco)
const DEFAULT_HUMAN_PAUSE_TTL_SEC = Number(process.env.AI_HUMAN_PAUSE_TTL_SECONDS) || 14400; // 4 horas
const PRESENCE_TTL_SEC = 12;                                                          // 12s (digitando/gravando)
const TRANSCRIPT_TTL_SEC = 300;                                                       // 5 min
const MEMORY_CACHE_TTL_SEC = 86400;                                                   // 24 horas
const TURNS_TTL_SEC = 21600;                                                          // 6 horas
const MAX_RECENT_TURNS = 6;                                                           // 3 trocas imediatas
const CONFIG_CACHE_TTL_SEC = 60;                                                      // 60s
const IGNORED_CACHE_TTL_SEC = 120;                                                    // 2 min
const ACTIVE_SESSION_TTL_SEC = 86400;                                                 // 24 horas (sessão de atendimento)

// Fallback em RAM com expiração + teto de memória (usado como cache quente e fallback se Redis oscilar)
const MAX_RAM_STORE_KEYS = 20000;
const ramStore = new Map();

const ramSet = (key, value, ttlSec) => {
    if (ramStore.size >= MAX_RAM_STORE_KEYS && !ramStore.has(key)) {
        const firstKey = ramStore.keys().next().value;
        if (firstKey !== undefined) ramStore.delete(firstKey);
    }
    ramStore.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
};

const ramGet = (key) => {
    const entry = ramStore.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        ramStore.delete(key);
        return null;
    }
    return entry.value;
};

const ramDel = (...keys) => {
    for (const k of keys) ramStore.delete(k);
};

// Limpeza periódica do fallback RAM (evita crescimento indefinido)
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of ramStore.entries()) {
        if (now > v.expiresAt) ramStore.delete(k);
    }
}, 60_000).unref();

const getReadyRedis = () => {
    const redis = getRedisClient();
    return (redis && redis.status === 'ready') ? redis : null;
};

/**
 * Normaliza JID ou telefone para uma chave canônica estável por contato.
 * Ex: '5511999999999@s.whatsapp.net' -> '5511999999999'
 * Ex: '123456789@lid' -> '123456789@lid'
 */
export const normalizeContactKey = (jidOrPhone) => {
    if (!jidOrPhone) return '';
    const str = String(jidOrPhone).trim();
    if (str.includes('@lid')) {
        return `${str.split('@')[0].split(':')[0]}@lid`;
    }
    if (str.includes('@g.us')) {
        return `${str.split('@')[0]}@g.us`;
    }
    const digits = str.split('@')[0].split(':')[0].replace(/\D/g, '');
    return digits || str;
};

/**
 * Gera variantes equivalentes para celulares brasileiros (com e sem 9º dígito).
 * Ex: '5541992928800' <-> '554192928800'
 */
export const getBrPhoneVariants = (jidOrPhone) => {
    const base = normalizeContactKey(jidOrPhone);
    if (!base) return [];
    const set = new Set([base]);
    if (/^55\d{2}9\d{8}$/.test(base)) {
        set.add(base.slice(0, 4) + base.slice(5)); // remove 9º dígito
    } else if (/^55\d{2}[6-9]\d{7}$/.test(base)) {
        set.add(base.slice(0, 4) + '9' + base.slice(4)); // adiciona 9º dígito
    }
    return Array.from(set);
};

// ============================================================================
// 1. ANTI-ECO (IDs enviados pela IA / Automações — Dual-Write RAM + Redis)
// ============================================================================
export const markAiSent = async (sessionId, msgId, origin = 'ai') => {
    if (!sessionId || !msgId) return;
    const key = `ai:sent:${sessionId}:${msgId}`;
    // SEMPRE grava em RAM primeiro (imune a queda do Redis entre envio e echo do Baileys!)
    ramSet(key, origin, SENT_ID_TTL_SEC);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.set(key, origin, 'EX', SENT_ID_TTL_SEC); } catch {}
    }
};

export const isAiSent = async (sessionId, msgId) => {
    if (!sessionId || !msgId) return false;
    const key = `ai:sent:${sessionId}:${msgId}`;
    if (ramGet(key)) return true;
    const redis = getReadyRedis();
    if (redis) {
        try {
            const val = await redis.get(key);
            return Boolean(val);
        } catch {}
    }
    return false;
};

// ============================================================================
// 2. TRAVA DE PAUSA HUMANA (Celular ou Tela do Wancora CRM — Dual-Write RAM + Redis)
// ============================================================================
export const pauseAI = async (companyId, jidOrPhone, reason = 'human_phone', ttlSec = DEFAULT_HUMAN_PAUSE_TTL_SEC) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return;
    const variants = getBrPhoneVariants(contactKey);
    const payload = JSON.stringify({ reason, pausedAt: Date.now() });
    const redis = getReadyRedis();

    for (const variant of variants) {
        const key = `ai:paused:${companyId}:${variant}`;
        ramSet(key, payload, ttlSec);
        ramDel(`ai:active_session:${companyId}:${variant}`);
        if (redis) {
            try {
                await redis.set(key, payload, 'EX', ttlSec);
                await redis.del(
                    `ai_buffer_list:${companyId}:${variant}`,
                    `ai_buffer_time:${companyId}:${variant}`,
                    `ai:active_session:${companyId}:${variant}`
                );
            } catch {}
        }
    }
};

export const resumeAI = async (companyId, jidOrPhone) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return;
    const variants = getBrPhoneVariants(contactKey);
    const redis = getReadyRedis();
    for (const variant of variants) {
        const key = `ai:paused:${companyId}:${variant}`;
        ramDel(key);
        if (redis) {
            try { await redis.del(key); } catch {}
        }
    }
};

export const isAIPaused = async (companyId, jidOrPhone) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return { paused: false, reason: null };
    const variants = getBrPhoneVariants(contactKey);
    const redis = getReadyRedis();
    for (const variant of variants) {
        const key = `ai:paused:${companyId}:${variant}`;
        let raw = ramGet(key);
        if (!raw && redis) {
            try { raw = await redis.get(key); } catch {}
        }
        if (!raw) continue;
        try {
            const parsed = JSON.parse(raw);
            return { paused: true, reason: parsed.reason || 'paused' };
        } catch {
            return { paused: true, reason: 'paused' };
        }
    }
    return { paused: false, reason: null };
};

// ============================================================================
// 3. OBSERVADOR DE PRESENÇA (composing / recording — Dual-Write RAM + Redis)
// ============================================================================
export const setClientPresence = async (companyId, jidOrPhone, state) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return;
    const key = `ai:presence:${companyId}:${contactKey}`;
    const redis = getReadyRedis();

    if (state === 'composing' || state === 'recording') {
        ramSet(key, state, PRESENCE_TTL_SEC);
        if (redis) {
            try { await redis.set(key, state, 'EX', PRESENCE_TTL_SEC); } catch {}
        }
    } else {
        ramDel(key);
        if (redis) {
            try { await redis.del(key); } catch {}
        }
    }
};

export const isClientActive = async (companyId, jidOrPhone) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return false;
    const key = `ai:presence:${companyId}:${contactKey}`;
    const ramVal = ramGet(key);
    if (ramVal === 'composing' || ramVal === 'recording') return true;
    const redis = getReadyRedis();
    if (redis) {
        try {
            const val = await redis.get(key);
            return val === 'composing' || val === 'recording';
        } catch {}
    }
    return false;
};

// ============================================================================
// 4. PONTE DIRETA DE TRANSCRIÇÃO (RAM/Redis — Sem ler tabela `messages`)
// ============================================================================
export const markTranscriptPending = async (msgId) => {
    if (!msgId) return;
    const key = `ai:transcript_pending:${msgId}`;
    ramSet(key, '1', 60);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.set(key, '1', 'EX', 60); } catch {}
    }
};

export const setTranscript = async (msgId, text) => {
    if (!msgId) return;
    const key = `ai:transcript:${msgId}`;
    const pendingKey = `ai:transcript_pending:${msgId}`;
    if (text) ramSet(key, text, TRANSCRIPT_TTL_SEC);
    ramDel(pendingKey);
    const redis = getReadyRedis();
    if (redis) {
        try {
            if (text) await redis.set(key, text, 'EX', TRANSCRIPT_TTL_SEC);
            await redis.del(pendingKey);
        } catch {}
    }
};

export const getTranscript = async (msgId) => {
    if (!msgId) return null;
    const key = `ai:transcript:${msgId}`;
    const redis = getReadyRedis();
    if (redis) {
        try { return await redis.get(key); } catch {}
    }
    return ramGet(key);
};

export const isTranscriptPending = async (msgId) => {
    if (!msgId) return false;
    const key = `ai:transcript_pending:${msgId}`;
    const redis = getReadyRedis();
    if (redis) {
        try { return Boolean(await redis.get(key)); } catch {}
    }
    return Boolean(ramGet(key));
};

// ============================================================================
// 5. MEMÓRIA RESUMIDA DO LEAD (`ai_lead_memories` + Cache Redis)
// ============================================================================
export const getLeadMemory = async (companyId, jidOrPhone) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return { contactKey, leadName: '', summary: '', lastInteractionAt: null };

    const key = `ai:memory:${companyId}:${contactKey}`;
    const redis = getReadyRedis();
    let cached = null;
    if (redis) {
        try { cached = await redis.get(key); } catch {}
    }
    if (!cached) cached = ramGet(key);

    if (cached) {
        try {
            return JSON.parse(cached);
        } catch {}
    }

    // Cache miss: busca apenas na tabela dedicada `ai_lead_memories` (NUNCA em `messages`)
    try {
        const { data, error } = await supabase
            .from('ai_lead_memories')
            .select('contact_key, lead_name, summary, last_interaction_at')
            .eq('company_id', companyId)
            .eq('contact_key', contactKey)
            .maybeSingle();

        if (!error && data) {
            const mem = {
                contactKey: data.contact_key,
                leadName: data.lead_name || '',
                summary: data.summary || '',
                lastInteractionAt: data.last_interaction_at || null
            };
            const serialized = JSON.stringify(mem);
            ramSet(key, serialized, MEMORY_CACHE_TTL_SEC);
            if (redis) {
                try { await redis.set(key, serialized, 'EX', MEMORY_CACHE_TTL_SEC); } catch {}
            }
            return mem;
        }
    } catch (e) {
        console.warn(`⚠️ [AI STATE] Falha ao ler ai_lead_memories (${contactKey}):`, e.message);
    }

    return { contactKey, leadName: '', summary: '', lastInteractionAt: null };
};

export const saveLeadMemory = async (companyId, jidOrPhone, { leadName, summary }) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return;

    const nowIso = new Date().toISOString();
    const mem = {
        contactKey,
        leadName: (leadName || '').slice(0, 120),
        summary: (summary || '').slice(0, 600),
        lastInteractionAt: nowIso
    };

    const key = `ai:memory:${companyId}:${contactKey}`;
    const serialized = JSON.stringify(mem);
    ramSet(key, serialized, MEMORY_CACHE_TTL_SEC);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.set(key, serialized, 'EX', MEMORY_CACHE_TTL_SEC); } catch {}
    }

    // Write-behind assíncrono na tabela dedicada `ai_lead_memories`
    supabase
        .from('ai_lead_memories')
        .upsert({
            company_id: companyId,
            contact_key: contactKey,
            lead_name: mem.leadName || null,
            summary: mem.summary,
            last_interaction_at: nowIso,
            updated_at: nowIso
        }, { onConflict: 'company_id, contact_key' })
        .then(({ error }) => {
            if (error) console.warn(`⚠️ [AI STATE] Erro ao persistir ai_lead_memories:`, error.message);
        })
        .catch(() => {});
};

// ============================================================================
// 6. TURNOS IMEDIATOS NO REDIS (Máx 6 entradas — fluidez sem ler `messages`)
// ============================================================================
export const appendSessionTurn = async (companyId, jidOrPhone, role, text) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey || !text) return;

    const key = `ai:turns:${companyId}:${contactKey}`;
    const entry = JSON.stringify({ role, text: String(text).slice(0, 1200), ts: Date.now() });
    const redis = getReadyRedis();

    if (redis) {
        try {
            await redis.rpush(key, entry);
            await redis.ltrim(key, -MAX_RECENT_TURNS, -1);
            await redis.expire(key, TURNS_TTL_SEC);
            return;
        } catch {}
    }
    const list = ramGet(key) || [];
    list.push(entry);
    const trimmed = list.slice(-MAX_RECENT_TURNS);
    ramSet(key, trimmed, TURNS_TTL_SEC);
};

export const getRecentTurns = async (companyId, jidOrPhone) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return [];

    const key = `ai:turns:${companyId}:${contactKey}`;
    const redis = getReadyRedis();
    let rawList = null;
    if (redis) {
        try { rawList = await redis.lrange(key, 0, -1); } catch {}
    }
    if (!Array.isArray(rawList)) {
        rawList = ramGet(key) || [];
    }

    return rawList.map(item => {
        try { return JSON.parse(item); } catch { return null; }
    }).filter(Boolean);
};

// ============================================================================
// 7. CACHE DE CONFIGURAÇÃO DA EMPRESA (Agentes + ai_config) & BLACKLIST
// ============================================================================
export const getCompanyAIConfig = async (companyId) => {
    if (!companyId) return { agents: [], aiConfig: null };
    const key = `ai:config:${companyId}`;
    const redis = getReadyRedis();
    let cached = null;
    if (redis) {
        try { cached = await redis.get(key); } catch {}
    }
    if (!cached) cached = ramGet(key);

    if (cached) {
        try { return JSON.parse(cached); } catch {}
    }

    const [agentsRes, companyRes] = await Promise.all([
        supabase.from('agents').select('*').eq('company_id', companyId).eq('is_active', true),
        supabase.from('companies').select('ai_config').eq('id', companyId).maybeSingle()
    ]);

    const bundle = {
        agents: agentsRes.data || [],
        aiConfig: companyRes.data?.ai_config || null
    };

    // Não cacheia resposta degradada se houve erro transitório no Supabase
    if (!agentsRes.error && !companyRes.error) {
        const serialized = JSON.stringify(bundle);
        ramSet(key, serialized, CONFIG_CACHE_TTL_SEC);
        if (redis) {
            try { await redis.set(key, serialized, 'EX', CONFIG_CACHE_TTL_SEC); } catch {}
        }
    }

    return bundle;
};

export const invalidateCompanyAIConfig = async (companyId) => {
    if (!companyId) return;
    const key = `ai:config:${companyId}`;
    const cbKey = `ai:key_invalid:${companyId}`;
    // Sempre limpa RAM + Redis para eliminar split-brain
    ramDel(key, cbKey);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.del(key, cbKey); } catch {}
    }
};

export const markKeyInvalid = async (companyId, ttlSec = 600) => {
    if (!companyId) return;
    const key = `ai:key_invalid:${companyId}`;
    ramSet(key, '1', ttlSec);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.set(key, '1', 'EX', ttlSec); } catch {}
    }
};

export const isKeyInvalid = async (companyId) => {
    if (!companyId) return false;
    const key = `ai:key_invalid:${companyId}`;
    if (ramGet(key) === '1') return true;
    const redis = getReadyRedis();
    if (redis) {
        try { return (await redis.get(key)) === '1'; } catch {}
    }
    return false;
};

export const isContactIgnored = async (companyId, jid) => {
    const variants = getBrPhoneVariants(jid);
    if (!companyId || variants.length === 0) return false;
    const redis = getReadyRedis();

    for (const vKey of variants) {
        const key = `ai:ignored:${companyId}:${vKey}`;
        let cached = ramGet(key);
        if (cached === null && redis) {
            try { cached = await redis.get(key); } catch {}
        }
        if (cached !== null && cached !== undefined) {
            if (cached === '1') return true;
        }
    }

    // Verifica se a chave principal já tinha cache negativo '0'
    const primaryKey = `ai:ignored:${companyId}:${variants[0]}`;
    let primaryCached = ramGet(primaryKey);
    if (primaryCached === null && redis) {
        try { primaryCached = await redis.get(primaryKey); } catch {}
    }
    if (primaryCached === '0') return false;

    try {
        const jidCandidates = new Set([jid]);
        for (const v of variants) {
            if (v.includes('@')) jidCandidates.add(v);
            else jidCandidates.add(`${v}@s.whatsapp.net`);
        }

        const { data } = await supabase
            .from('contacts')
            .select('is_ignored')
            .eq('company_id', companyId)
            .in('jid', Array.from(jidCandidates))
            .eq('is_ignored', true)
            .limit(1);

        const flag = (data && data.length > 0) ? '1' : '0';
        for (const vKey of variants) {
            const key = `ai:ignored:${companyId}:${vKey}`;
            ramSet(key, flag, IGNORED_CACHE_TTL_SEC);
            if (redis) {
                try { await redis.set(key, flag, 'EX', IGNORED_CACHE_TTL_SEC); } catch {}
            }
        }
        return flag === '1';
    } catch {
        return false;
    }
};

export const invalidateContactIgnored = async (companyId, jids = []) => {
    if (!companyId) return;
    const list = Array.isArray(jids) ? jids : [jids];
    const keysSet = new Set();
    for (const j of list) {
        for (const vKey of getBrPhoneVariants(j)) {
            keysSet.add(`ai:ignored:${companyId}:${vKey}`);
        }
    }
    const keys = Array.from(keysSet);
    if (keys.length === 0) return;
    // Sempre limpa RAM + Redis
    ramDel(...keys);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.del(...keys); } catch {}
    }
};

// ============================================================================
// 8. WHITELIST / PASSE DE AUTORIZAÇÃO DE IA (Campanhas & Leads Específicos)
// ============================================================================
const DEFAULT_ALLOW_TTL_SEC = 86400 * 7; // 7 dias padrão
const NEGATIVE_ALLOW_CACHE_TTL_SEC = 120; // 2 min para cache negativo (evita query repetida)

export const authorizeLead = async (companyId, jidOrPhone, opts = {}) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return null;

    const {
        source = 'manual',
        campaignId = null,
        campaignName = null,
        agentId = null,
        offerContext = null,
        ttlSeconds = DEFAULT_ALLOW_TTL_SEC
    } = opts;

    const safeTtl = Math.max(60, Math.min(Number(ttlSeconds) || DEFAULT_ALLOW_TTL_SEC, 86400 * 365));
    const expiresAt = Date.now() + safeTtl * 1000;
    const payload = {
        authorized: true,
        source,
        campaignId,
        campaignName,
        agentId,
        offerContext: offerContext ? String(offerContext).slice(0, 800) : null,
        expiresAt
    };

    const key = `ai:allow:${companyId}:${contactKey}`;
    const serialized = JSON.stringify(payload);
    // Dual-write RAM + Redis: sobrevive à queda do Redis instantaneamente
    ramSet(key, serialized, safeTtl);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.set(key, serialized, 'EX', safeTtl); } catch {}
    }

    // Persiste em ai_lead_memories para sobreviver a restart do Redis
    try {
        await supabase.from('ai_lead_memories').upsert({
            company_id: companyId,
            contact_key: contactKey,
            ai_authorized_until: new Date(expiresAt).toISOString(),
            ai_auth_source: source,
            ai_auth_campaign_id: campaignId,
            ai_auth_campaign_name: campaignName,
            ai_auth_agent_id: agentId,
            ai_auth_context: payload.offerContext,
            updated_at: new Date().toISOString()
        }, { onConflict: 'company_id,contact_key' });
    } catch {
        // Falha silenciosa se migration ainda não foi aplicada (Redis mantém ativo)
    }

    return payload;
};

export const revokeLeadAuthorization = async (companyId, jidOrPhone) => {
    const variants = getBrPhoneVariants(jidOrPhone);
    if (!companyId || variants.length === 0) return;
    const contactKey = variants[0];

    // Dual-delete/invalidate: atualiza RAM imediatamente em TODAS as variantes (mesmo com Redis online!)
    for (const vKey of variants) {
        ramSet(`ai:allow:${companyId}:${vKey}`, 'NONE', NEGATIVE_ALLOW_CACHE_TTL_SEC);
    }

    const redis = getReadyRedis();
    if (redis) {
        try {
            const pipeline = redis.pipeline();
            for (const vKey of variants) {
                pipeline.set(`ai:allow:${companyId}:${vKey}`, 'NONE', 'EX', NEGATIVE_ALLOW_CACHE_TTL_SEC);
            }
            await pipeline.exec();
        } catch {}
    }

    try {
        await supabase.from('ai_lead_memories')
            .update({
                ai_authorized_until: null,
                ai_auth_source: null,
                ai_auth_campaign_id: null,
                ai_auth_campaign_name: null,
                ai_auth_agent_id: null,
                ai_auth_context: null,
                updated_at: new Date().toISOString()
            })
            .eq('company_id', companyId)
            .in('contact_key', variants);
    } catch {
        // Silencioso
    }
};

export const getLeadAuthorization = async (companyId, jidOrPhone) => {
    const variants = getBrPhoneVariants(jidOrPhone);
    if (!companyId || variants.length === 0) return { authorized: false };
    const contactKey = variants[0];

    const redis = getReadyRedis();

    // 1. Tenta cache RAM + Redis em todas as variantes (com e sem 9º dígito BR)
    let allNegative = true;
    for (const vKey of variants) {
        const key = `ai:allow:${companyId}:${vKey}`;
        let cached = ramGet(key);
        if (!cached && redis) {
            try { cached = await redis.get(key); } catch {}
        }
        if (cached && cached !== 'NONE') {
            try {
                const parsed = JSON.parse(cached);
                if (parsed.authorized && (!parsed.expiresAt || parsed.expiresAt > Date.now())) {
                    return parsed;
                }
            } catch {}
        }
        if (cached !== 'NONE') allNegative = false;
    }

    if (allNegative) {
        return { authorized: false };
    }

    // 2. Cache miss: consulta em lote na tabela ai_lead_memories para todas as variantes BR
    try {
        const { data: rows } = await supabase
            .from('ai_lead_memories')
            .select('contact_key, ai_authorized_until, ai_auth_source, ai_auth_campaign_id, ai_auth_campaign_name, ai_auth_agent_id, ai_auth_context')
            .eq('company_id', companyId)
            .in('contact_key', variants)
            .not('ai_authorized_until', 'is', null)
            .order('ai_authorized_until', { ascending: false })
            .limit(1);

        const data = rows?.[0];
        if (data?.ai_authorized_until) {
            const expiresAt = new Date(data.ai_authorized_until).getTime();
            const remainingSec = Math.floor((expiresAt - Date.now()) / 1000);
            if (remainingSec > 0) {
                const payload = {
                    authorized: true,
                    source: data.ai_auth_source || 'manual',
                    campaignId: data.ai_auth_campaign_id || null,
                    campaignName: data.ai_auth_campaign_name || null,
                    agentId: data.ai_auth_agent_id || null,
                    offerContext: data.ai_auth_context || null,
                    expiresAt
                };
                const serialized = JSON.stringify(payload);
                for (const vKey of variants) {
                    const key = `ai:allow:${companyId}:${vKey}`;
                    ramSet(key, serialized, remainingSec);
                    if (redis) {
                        try { await redis.set(key, serialized, 'EX', remainingSec); } catch {}
                    }
                }
                return payload;
            }
        }
    } catch {
        // Silencioso
    }

    // Grava cache negativo curto na chave principal (dual-write protegido)
    const primaryKey = `ai:allow:${companyId}:${contactKey}`;
    ramSet(primaryKey, 'NONE', NEGATIVE_ALLOW_CACHE_TTL_SEC);
    if (redis) {
        try { await redis.set(primaryKey, 'NONE', 'EX', NEGATIVE_ALLOW_CACHE_TTL_SEC); } catch {}
    }

    return { authorized: false };
};

// ============================================================================
// 10. SESSÃO ATIVA DE ATENDIMENTO (Primeiro Atendimento / Palavra-Chave / Campanha)
// Mantém o agente engajado na conversa até despedida, agendamento, handoff ou humano assumir.
// ============================================================================
export const setActiveAgentSession = async (companyId, jidOrPhone, sessionData, ttlSec = ACTIVE_SESSION_TTL_SEC) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey || !sessionData?.agentId) return;
    const key = `ai:active_session:${companyId}:${contactKey}`;
    const payload = JSON.stringify({
        agentId: sessionData.agentId,
        triggerType: sessionData.triggerType || 'unknown',
        startedAt: sessionData.startedAt || Date.now(),
        updatedAt: Date.now()
    });
    ramSet(key, payload, ttlSec);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.set(key, payload, 'EX', ttlSec); } catch {}
    }
};

export const getActiveAgentSession = async (companyId, jidOrPhone) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return null;
    const key = `ai:active_session:${companyId}:${contactKey}`;
    let raw = ramGet(key);
    if (!raw) {
        const redis = getReadyRedis();
        if (redis) {
            try { raw = await redis.get(key); } catch {}
        }
    }
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
};

export const clearActiveAgentSession = async (companyId, jidOrPhone) => {
    const contactKey = normalizeContactKey(jidOrPhone);
    if (!companyId || !contactKey) return;
    const key = `ai:active_session:${companyId}:${contactKey}`;
    ramDel(key);
    const redis = getReadyRedis();
    if (redis) {
        try { await redis.del(key); } catch {}
    }
};

export const aiStateStore = {
    normalizeContactKey,
    markAiSent,
    isAiSent,
    pauseAI,
    resumeAI,
    isAIPaused,
    setClientPresence,
    isClientActive,
    markTranscriptPending,
    setTranscript,
    getTranscript,
    isTranscriptPending,
    getLeadMemory,
    saveLeadMemory,
    appendSessionTurn,
    getRecentTurns,
    getCompanyAIConfig,
    invalidateCompanyAIConfig,
    markKeyInvalid,
    isKeyInvalid,
    isContactIgnored,
    invalidateContactIgnored,
    authorizeLead,
    revokeLeadAuthorization,
    getLeadAuthorization,
    setActiveAgentSession,
    getActiveAgentSession,
    clearActiveAgentSession
};

export default aiStateStore;
