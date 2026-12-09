// =============================================================================
// 🎯 LEAD TRACKER O(1) — Rastreamento Ultra-Rápido de Leads & Mensagens
// =============================================================================
// Mantém em RAM (LRU até 5.000 leads) + espelho assíncrono no Redis (TTL 7 dias)
// o dossiê completo de cada lead ativo:
//   - id, nome, telefone, telefone canônico (BR 8/9 dígitos), jid, lid
//   - instância (session_id), campanha (campaign_id, campaign_name, agent_id, offer_context)
//   - dados extras do lead (tags, pipeline_stage_id, email, custom_fields)
//   - ring buffer das últimas 20 mensagens (enviadas e recebidas) com:
//       tracking_code único (TRK-...), whatsapp_id, direction, origin,
//       content (mensagem inteira), message_type, timestamp exato e session_id.
//
// Objetivo:
//   Permitir que a IA (execução direta no Baileys) e o Recovery Watchdog
//   identifiquem em <1ms de qual campanha o lead veio e retomem qualquer
//   conversa no vácuo sem depender de queries pesadas ou locks do BullMQ.
// =============================================================================

import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import getRedisClient from '../redisClient.js';

const supabaseFallback = (process.env.SUPABASE_URL && process.env.SUPABASE_KEY)
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, { auth: { persistSession: false } })
    : null;

const MAX_RAM_LEADS = 5000;
const MAX_MESSAGES_PER_LEAD = 20;
const REDIS_TTL_SEC = 7 * 24 * 60 * 60; // 7 dias

// Armazenamento primário em RAM: primaryKey (`${companyId}:${canonicalKey}`) -> LeadTrackingRecord
const primaryStore = new Map();
// Índices secundários O(1) -> primaryKey
const indexByLeadId = new Map();      // `${companyId}:${leadId}` -> primaryKey
const indexByJid = new Map();         // `${companyId}:${jid}` -> primaryKey
const indexByLid = new Map();         // `${companyId}:${lid}` -> primaryKey
const indexByRawPhone = new Map();    // `${companyId}:${rawPhone}` -> primaryKey
const indexByTrackingCode = new Map(); // `TRK-...` -> { primaryKey, message }

/**
 * Gera um código de rastreamento único, curto e ordenável no tempo.
 * Ex: TRK-M9X4K2-A7F1
 */
export const generateTrackingCode = () => {
    const ts = Date.now().toString(36).toUpperCase();
    const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `TRK-${ts}-${rand}`;
};

/**
 * Normaliza telefone brasileiro para chave canônica (unifica 8 e 9 dígitos + DDI 55).
 * Números internacionais vindos de JID (@s.whatsapp.net) já possuem DDI e não recebem prefixo 55.
 */
export const canonicalizePhone = (input) => {
    if (!input) return '';
    const strInput = String(input);
    const isFromJid = strInput.includes('@');
    const raw = strInput.split('@')[0].replace(/\D/g, '');
    if (!raw) return '';
    // Se vier sem JID (planilha/input local BR) com 10 ou 11 dígitos, assume Brasil (55)
    let digits = raw;
    if (!isFromJid && (digits.length === 10 || digits.length === 11)) {
        digits = `55${digits}`;
    }
    // Unifica 9º dígito BR: 55 + DD + 9 + 8 dígitos (13) -> 55 + DD + 8 dígitos (12)
    if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
        return digits.slice(0, 4) + digits.slice(5);
    }
    return digits;
};

const buildPrimaryKey = (companyId, { phone, jid, lid, leadId }) => {
    const cPhone = canonicalizePhone(phone || (jid && !jid.includes('@lid') ? jid : ''));
    if (cPhone) return `${companyId}:p:${cPhone}`;
    if (lid) return `${companyId}:lid:${String(lid).trim()}`;
    if (jid) return `${companyId}:jid:${String(jid).trim()}`;
    if (leadId) return `${companyId}:id:${String(leadId).trim()}`;
    return null;
};

const evictIfNeeded = () => {
    if (primaryStore.size <= MAX_RAM_LEADS) return;
    // Remove os 10% mais antigos (Map preserva ordem de inserção; re-inserimos no touch)
    const toRemove = Math.ceil(MAX_RAM_LEADS * 0.1);
    let count = 0;
    for (const [key, rec] of primaryStore.entries()) {
        primaryStore.delete(key);
        if (rec.lead_id) indexByLeadId.delete(`${rec.company_id}:${rec.lead_id}`);
        if (rec.jid) indexByJid.delete(`${rec.company_id}:${rec.jid}`);
        if (rec.lid) indexByLid.delete(`${rec.company_id}:${rec.lid}`);
        if (rec.phone) indexByRawPhone.delete(`${rec.company_id}:${rec.phone}`);
        if (rec.canonical_phone) indexByRawPhone.delete(`${rec.company_id}:${rec.canonical_phone}`);
        if (Array.isArray(rec.last_messages)) {
            for (const m of rec.last_messages) {
                if (m.tracking_code) indexByTrackingCode.delete(m.tracking_code);
            }
        }
        count++;
        if (count >= toRemove) break;
    }
};

const attachIndexes = (primaryKey, rec) => {
    const cid = rec.company_id;
    if (rec.lead_id) indexByLeadId.set(`${cid}:${rec.lead_id}`, primaryKey);
    if (rec.jid) indexByJid.set(`${cid}:${rec.jid}`, primaryKey);
    if (rec.lid) indexByLid.set(`${cid}:${rec.lid}`, primaryKey);
    if (rec.phone) indexByRawPhone.set(`${cid}:${rec.phone}`, primaryKey);
    if (rec.canonical_phone) indexByRawPhone.set(`${cid}:${rec.canonical_phone}`, primaryKey);
};

const mirrorToRedisAsync = (primaryKey, rec, newTrackingCode = null) => {
    const redis = getRedisClient();
    if (!redis || redis.status !== 'ready') return;

    Promise.resolve().then(async () => {
        const payload = JSON.stringify(rec);
        const pipeline = redis.pipeline();
        pipeline.set(`trk:rec:${primaryKey}`, payload, 'EX', REDIS_TTL_SEC);

        if (rec.lid) {
            pipeline.set(`trk:idx:lid:${rec.company_id}:${rec.lid}`, primaryKey, 'EX', REDIS_TTL_SEC);
        }
        if (rec.lead_id) {
            pipeline.set(`trk:idx:id:${rec.company_id}:${rec.lead_id}`, primaryKey, 'EX', REDIS_TTL_SEC);
        }
        if (newTrackingCode) {
            pipeline.set(`trk:code:${newTrackingCode}`, primaryKey, 'EX', REDIS_TTL_SEC);
        }
        await pipeline.exec();
    }).catch(() => {
        // Silencioso: falha no Redis NUNCA pode bloquear o hot-path do Baileys
    });
};

/**
 * Localiza chave primária existente em RAM a partir de qualquer identificador conhecido.
 */
const findExistingPrimaryKeyInRam = (companyId, { phone, jid, lid, leadId, trackingCode } = {}) => {
    if (trackingCode && indexByTrackingCode.has(trackingCode)) {
        return indexByTrackingCode.get(trackingCode).primaryKey;
    }
    if (leadId && indexByLeadId.has(`${companyId}:${leadId}`)) {
        return indexByLeadId.get(`${companyId}:${leadId}`);
    }
    if (jid && indexByJid.has(`${companyId}:${jid}`)) {
        return indexByJid.get(`${companyId}:${jid}`);
    }
    if (lid && indexByLid.has(`${companyId}:${lid}`)) {
        return indexByLid.get(`${companyId}:${lid}`);
    }
    const rawDigits = String(phone || (jid && !jid.includes('@lid') ? jid : '')).split('@')[0].replace(/\D/g, '');
    if (rawDigits && indexByRawPhone.has(`${companyId}:${rawDigits}`)) {
        return indexByRawPhone.get(`${companyId}:${rawDigits}`);
    }
    const cPhone = canonicalizePhone(rawDigits);
    if (cPhone) {
        const directKey = `${companyId}:p:${cPhone}`;
        if (primaryStore.has(directKey)) return directKey;
        if (indexByRawPhone.has(`${companyId}:${cPhone}`)) {
            return indexByRawPhone.get(`${companyId}:${cPhone}`);
        }
    }
    return null;
};

/**
 * Mescla um registro secundário (ex: criado inicialmente só por @lid) no registro canônico por telefone.
 */
const migrateRecordIfPhoneResolved = (oldKey, newKey, rec) => {
    if (!oldKey || !newKey || oldKey === newKey) return oldKey;
    const existingTarget = primaryStore.get(newKey);
    if (existingTarget) {
        // Mescla histórico de mensagens sem duplicar
        const seenIds = new Set(existingTarget.last_messages.map(m => m.tracking_code || m.whatsapp_id));
        for (const m of rec.last_messages || []) {
            const k = m.tracking_code || m.whatsapp_id;
            if (k && !seenIds.has(k)) {
                existingTarget.last_messages.push(m);
                seenIds.add(k);
            }
        }
        existingTarget.last_messages.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        if (existingTarget.last_messages.length > MAX_MESSAGES_PER_LEAD) {
            existingTarget.last_messages = existingTarget.last_messages.slice(-MAX_MESSAGES_PER_LEAD);
        }
        existingTarget.lid = existingTarget.lid || rec.lid;
        existingTarget.lead_id = existingTarget.lead_id || rec.lead_id;
        existingTarget.campaign_id = existingTarget.campaign_id || rec.campaign_id;
        existingTarget.campaign_name = existingTarget.campaign_name || rec.campaign_name;
        existingTarget.agent_id = existingTarget.agent_id || rec.agent_id;
        if (typeof rec.ai_authorized === 'boolean' && existingTarget.ai_authorized === null) {
            existingTarget.ai_authorized = rec.ai_authorized;
        }
        existingTarget.offer_context = existingTarget.offer_context || rec.offer_context;
        primaryStore.delete(oldKey);
        attachIndexes(newKey, existingTarget);
        for (const m of existingTarget.last_messages || []) {
            if (m.tracking_code) indexByTrackingCode.set(m.tracking_code, { primaryKey: newKey, message: m });
        }
        return newKey;
    }

    primaryStore.delete(oldKey);
    primaryStore.set(newKey, rec);
    attachIndexes(newKey, rec);
    for (const m of rec.last_messages || []) {
        if (m.tracking_code) indexByTrackingCode.set(m.tracking_code, { primaryKey: newKey, message: m });
    }
    return newKey;
};

export const leadTracker = {
    generateTrackingCode,
    canonicalizePhone,

    /**
     * Atualiza/cria o dossiê de rastreamento de um lead em RAM + espelho Redis.
     * Chamar ao disparar campanha, cadência, fluxo, receber mensagem ou sincronizar CRM.
     */
    upsertLeadContext: (companyId, data = {}, { skipRedisMirror = false } = {}) => {
        if (!companyId) return null;

        const incomingJid = data.jid || (data.remote_jid && !String(data.remote_jid).includes('@lid') ? data.remote_jid : null);
        const incomingLid = data.lid || (data.remote_jid && String(data.remote_jid).includes('@lid') ? data.remote_jid : null);
        const rawPhone = String(data.phone || (incomingJid ? incomingJid.split('@')[0] : '')).replace(/\D/g, '') || null;
        const cPhone = canonicalizePhone(rawPhone);

        let primaryKey = findExistingPrimaryKeyInRam(companyId, {
            phone: rawPhone,
            jid: incomingJid,
            lid: incomingLid,
            leadId: data.lead_id
        });

        const preferredKey = buildPrimaryKey(companyId, {
            phone: rawPhone,
            jid: incomingJid,
            lid: incomingLid,
            leadId: data.lead_id
        });

        if (!primaryKey) {
            primaryKey = preferredKey;
        }
        if (!primaryKey) return null;

        let rec = primaryStore.get(primaryKey);
        if (!rec) {
            rec = {
                company_id: companyId,
                lead_id: null,
                lead_name: null,
                phone: null,
                canonical_phone: null,
                jid: null,
                lid: null,
                email: null,
                tags: [],
                pipeline_stage_id: null,
                owner_id: null,
                custom_fields: {},
                session_id: null,
                campaign_id: null,
                campaign_name: null,
                cadence_id: null,
                agent_id: null,
                ai_authorized: null,
                source: null,
                offer_context: null,
                last_tracking_code: null,
                last_inbound_at: null,
                last_outbound_at: null,
                last_direction: null,
                last_messages: [],
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            };
        } else if (preferredKey && preferredKey !== primaryKey && preferredKey.includes(':p:')) {
            primaryKey = migrateRecordIfPhoneResolved(primaryKey, preferredKey, rec);
            rec = primaryStore.get(primaryKey) || rec;
        }

        // Mescla campos apenas quando fornecidos (não sobrescreve com null/undefined)
        if (data.lead_id) rec.lead_id = data.lead_id;
        if (data.lead_name || data.name || data.push_name) {
            const candidateName = String(data.lead_name || data.name || data.push_name).trim();
            if (candidateName && candidateName !== 'Cliente') {
                rec.lead_name = rec.lead_name || candidateName;
                if (data.lead_name || data.name) rec.lead_name = candidateName;
            }
        }
        if (rawPhone) rec.phone = rawPhone;
        if (cPhone) rec.canonical_phone = cPhone;
        if (incomingJid) rec.jid = incomingJid;
        if (incomingLid) rec.lid = incomingLid;
        if (data.email) rec.email = data.email;
        if (Array.isArray(data.tags) && data.tags.length > 0) rec.tags = Array.from(new Set([...(rec.tags || []), ...data.tags]));
        if (data.pipeline_stage_id) rec.pipeline_stage_id = data.pipeline_stage_id;
        if (data.owner_id) rec.owner_id = data.owner_id;
        if (data.custom_fields && typeof data.custom_fields === 'object') {
            rec.custom_fields = { ...(rec.custom_fields || {}), ...data.custom_fields };
        }
        if (data.session_id) rec.session_id = data.session_id;
        if (data.campaign_id) rec.campaign_id = data.campaign_id;
        if (data.campaign_name) rec.campaign_name = data.campaign_name;
        if (data.cadence_id) rec.cadence_id = data.cadence_id;
        if (data.agent_id) rec.agent_id = data.agent_id;
        if (typeof data.ai_authorized === 'boolean') rec.ai_authorized = data.ai_authorized;
        if (data.source) rec.source = data.source;
        if (data.offer_context) rec.offer_context = data.offer_context;

        rec.updated_at = new Date().toISOString();

        // LRU touch: re-insere no final do Map
        primaryStore.delete(primaryKey);
        primaryStore.set(primaryKey, rec);
        attachIndexes(primaryKey, rec);
        evictIfNeeded();

        if (!skipRedisMirror) {
            mirrorToRedisAsync(primaryKey, rec);
        }
        return rec;
    },

    /**
     * Registra uma mensagem (enviada ou recebida) com `tracking_code` único,
     * horário exato, mensagem inteira, instância e contexto de campanha.
     */
    recordMessage: (companyId, {
        remote_jid,
        jid,
        lid,
        phone,
        lead_id,
        lead_name,
        push_name,
        session_id,
        whatsapp_id,
        direction, // 'in' | 'out'
        origin = 'unknown', // 'client' | 'ai' | 'campaign' | 'cadence' | 'flow' | 'human_web' | 'human_phone' | 'agenda'
        content = '',
        message_type = 'text',
        timestamp = null,
        campaign_id = null,
        campaign_name = null,
        agent_id = null,
        source = null,
        offer_context = null
    } = {}) => {
        if (!companyId) return { trackingCode: null, record: null };

        const rec = leadTracker.upsertLeadContext(companyId, {
            remote_jid,
            jid,
            lid,
            phone,
            lead_id,
            lead_name,
            push_name,
            session_id,
            campaign_id,
            campaign_name,
            agent_id,
            source,
            offer_context
        }, { skipRedisMirror: true });
        if (!rec) return { trackingCode: null, record: null };

        const primaryKey = findExistingPrimaryKeyInRam(companyId, {
            phone: rec.phone,
            jid: rec.jid,
            lid: rec.lid,
            leadId: rec.lead_id
        });

        const tsMs = timestamp ? new Date(timestamp).getTime() : Date.now();
        const isoTime = new Date(Number.isFinite(tsMs) ? tsMs : Date.now()).toISOString();
        const trackingCode = generateTrackingCode();

        const msgEntry = {
            tracking_code: trackingCode,
            whatsapp_id: whatsapp_id || null,
            direction: direction === 'out' ? 'out' : 'in',
            origin,
            content: String(content || ''),
            message_type: message_type || 'text',
            session_id: session_id || rec.session_id || null,
            campaign_id: campaign_id || rec.campaign_id || null,
            agent_id: agent_id || rec.agent_id || null,
            timestamp: isoTime,
            ts: Number.isFinite(tsMs) ? tsMs : Date.now()
        };

        // Evita duplicata exata pelo mesmo whatsapp_id + direction
        if (msgEntry.whatsapp_id) {
            const existingIdx = rec.last_messages.findIndex(
                m => m.whatsapp_id === msgEntry.whatsapp_id && m.direction === msgEntry.direction
            );
            if (existingIdx >= 0) {
                rec.last_messages[existingIdx] = {
                    ...rec.last_messages[existingIdx],
                    content: msgEntry.content || rec.last_messages[existingIdx].content
                };
                return {
                    trackingCode: rec.last_messages[existingIdx].tracking_code,
                    record: rec,
                    message: rec.last_messages[existingIdx]
                };
            }
        }

        rec.last_messages.push(msgEntry);
        if (rec.last_messages.length > MAX_MESSAGES_PER_LEAD) {
            const dropped = rec.last_messages.shift();
            if (dropped?.tracking_code) indexByTrackingCode.delete(dropped.tracking_code);
        }

        rec.last_tracking_code = trackingCode;
        rec.last_direction = msgEntry.direction;
        if (msgEntry.direction === 'in') {
            rec.last_inbound_at = isoTime;
        } else {
            rec.last_outbound_at = isoTime;
        }
        rec.updated_at = isoTime;

        if (primaryKey) {
            indexByTrackingCode.set(trackingCode, { primaryKey, message: msgEntry });
            mirrorToRedisAsync(primaryKey, rec, trackingCode);
        }

        return { trackingCode, record: rec, message: msgEntry };
    },

    /**
     * Consulta ultra-rápida O(1) em RAM, com fallback assíncrono em Redis (cold-start).
     * Retorna o dossiê completo do lead (incluindo campanha, agente e últimas mensagens rastreadas).
     */
    resolveFast: async (companyId, { jid, lid, phone, leadId, trackingCode } = {}) => {
        if (!companyId && !trackingCode) return null;

        // 1. Hot-path RAM (< 0.05ms)
        const ramKey = findExistingPrimaryKeyInRam(companyId, { phone, jid, lid, leadId, trackingCode });
        if (ramKey && primaryStore.has(ramKey)) {
            const rec = primaryStore.get(ramKey);
            if (!companyId || rec?.company_id === companyId) {
                return rec;
            }
            return null;
        }

        // 2. Fallback Redis (cold-start após restart do Render)
        const redis = getRedisClient();
        if (!redis || redis.status !== 'ready') return null;

        try {
            let targetKey = null;
            if (trackingCode) {
                targetKey = await redis.get(`trk:code:${trackingCode}`);
            }
            if (!targetKey && companyId) {
                const cPhone = canonicalizePhone(phone || (jid && !String(jid).includes('@lid') ? jid : ''));
                if (cPhone) {
                    const directKey = `${companyId}:p:${cPhone}`;
                    const rawDirect = await redis.get(`trk:rec:${directKey}`);
                    if (rawDirect) {
                        const parsed = JSON.parse(rawDirect);
                        if (!companyId || parsed?.company_id === companyId) {
                            evictIfNeeded();
                            primaryStore.set(directKey, parsed);
                            attachIndexes(directKey, parsed);
                            return parsed;
                        }
                    }
                }
                if (lid) {
                    targetKey = await redis.get(`trk:idx:lid:${companyId}:${lid}`);
                }
                if (!targetKey && leadId) {
                    targetKey = await redis.get(`trk:idx:id:${companyId}:${leadId}`);
                }
            }

            if (targetKey) {
                const raw = await redis.get(`trk:rec:${targetKey}`);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (companyId && parsed?.company_id !== companyId) {
                        return null;
                    }
                    evictIfNeeded();
                    primaryStore.set(targetKey, parsed);
                    attachIndexes(targetKey, parsed);
                    return parsed;
                }
            }
        } catch {
            // Falha no Redis não interrompe fluxo
        }

        return null;
    },

    /**
     * Retorna leads rastreados em RAM cuja última mensagem é do cliente (`direction === 'in'`)
     * e está aguardando resposta dentro da janela [minAgeMs, maxAgeMs].
     * Usado pelo Recovery Watchdog para resgate instantâneo mesmo se o banco oscilar.
     */
    getUnansweredTrackedLeads: ({ companyId = null, sessionId = null, minAgeMs = 60000, maxAgeMs = 12 * 60 * 60 * 1000 } = {}) => {
        const now = Date.now();
        const results = [];

        for (const rec of primaryStore.values()) {
            if (companyId && rec.company_id !== companyId) continue;
            if (sessionId && rec.session_id && rec.session_id !== sessionId) continue;
            if (rec.last_direction !== 'in') continue;
            if (!rec.last_messages || rec.last_messages.length === 0) continue;

            const lastMsg = rec.last_messages[rec.last_messages.length - 1];
            if (!lastMsg || lastMsg.direction !== 'in') continue;

            const ageMs = now - (lastMsg.ts || new Date(lastMsg.timestamp).getTime());
            if (ageMs < minAgeMs || ageMs > maxAgeMs) continue;

            results.push({ record: rec, lastMessage: lastMsg, ageMs });
        }

        return results;
    },

    /**
     * Identificação inteligente de fallback para mensagens vindas de @lid/JID diferente
     * que ainda não está no identity_map:
     * 1) Correspondência exata (ou trecho >= 12 chars) entre mensagem citada/enviada e last_messages (direction === 'out')
     * 2) Similaridade de nome do perfil (pushName vs lead_name) dentro da janela de 72h na mesma instância
     * Proteção contra homônimos: se houver 2+ candidatos qualificados, aborta (retorna null).
     * Nunca grava link_identities permanente no banco baseado apenas em substring de nome.
     */
    resolveByMessageOrProfile: async (companyId, { sessionId = null, quotedText = null, pushName = null, lid = null, maxWindowMs = 72 * 60 * 60 * 1000 } = {}) => {
        if (!companyId) return null;
        const norm = (s) => String(s || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/\s+/g, ' ')
            .trim();

        const normQuoted = norm(quotedText);
        const normPush = norm(pushName);
        const now = Date.now();
        const ramCandidates = [];

        for (const [primaryKey, rec] of primaryStore.entries()) {
            if (rec.company_id !== companyId) continue;
            if (!rec.phone && !rec.jid) continue;

            const updatedAtMs = rec.updated_at ? new Date(rec.updated_at).getTime() : 0;
            if (updatedAtMs && (now - updatedAtMs) > maxWindowMs) continue;

            let score = 0;
            let matchedByQuote = false;
            if (sessionId && rec.session_id === sessionId) score += 0.15;

            // Critério 1: Correspondência exata da última mensagem enviada pela campanha
            if (normQuoted.length >= 12 && Array.isArray(rec.last_messages)) {
                for (const m of rec.last_messages) {
                    if (m.direction !== 'out' || !m.content) continue;
                    const normOut = norm(m.content);
                    if (!normOut) continue;
                    if (normOut === normQuoted || (normQuoted.length >= 20 && (normOut.includes(normQuoted) || normQuoted.includes(normOut)))) {
                        score += 1.0;
                        matchedByQuote = true;
                        break;
                    }
                }
            }

            // Critério 2: Similaridade de nome do perfil (pushName vs lead_name) + recência
            if (normPush.length >= 3 && rec.lead_name) {
                const normLead = norm(rec.lead_name);
                if (normLead && normLead !== 'cliente') {
                    if (normLead === normPush) {
                        score += 0.85;
                    } else if (normLead.includes(normPush) || normPush.includes(normLead)) {
                        score += 0.65;
                    } else {
                        const pushTokens = new Set(normPush.split(' ').filter(t => t.length >= 3));
                        const leadTokens = normLead.split(' ').filter(t => t.length >= 3);
                        if (pushTokens.size > 0 && leadTokens.length > 0) {
                            const overlap = leadTokens.filter(t => pushTokens.has(t)).length;
                            const ratio = overlap / Math.max(pushTokens.size, leadTokens.length);
                            if (ratio >= 0.6) score += ratio * 0.7;
                        }
                    }
                }
            }

            if (score >= 0.75) {
                ramCandidates.push({ primaryKey, rec, score, matchedByQuote });
            }
        }

        // Só aceita se houver match único inequívoco (evita fundir homônimos ex: "João" / "Maria")
        if (ramCandidates.length === 1) {
            const bestMatch = ramCandidates[0];
            if (lid && !bestMatch.rec.lid && bestMatch.matchedByQuote) {
                bestMatch.rec.lid = lid;
                attachIndexes(bestMatch.primaryKey, bestMatch.rec);
                mirrorToRedisAsync(bestMatch.primaryKey, bestMatch.rec);
            }
            return bestMatch.rec;
        }
        if (ramCandidates.length > 1) {
            return null;
        }

        // 🔄 FALLBACK COLD-START (pós-restart do servidor): busca no Supabase por mensagem exata citada ou nome similar em disparos recentes (72h)
        if (supabaseFallback && (normQuoted.length >= 12 || normPush.length >= 3)) {
            try {
                const sinceIso = new Date(now - maxWindowMs).toISOString();
                let resolvedPhone = null;
                let resolvedName = null;
                let matchedByQuote = false;

                if (normQuoted.length >= 12) {
                    const { data: outMsgs } = await supabaseFallback
                        .from('messages')
                        .select('remote_jid, content, created_at')
                        .eq('company_id', companyId)
                        .eq('from_me', true)
                        .gte('created_at', sinceIso)
                        .not('remote_jid', 'like', '%@g.us')
                        .not('remote_jid', 'like', '%@lid')
                        .order('created_at', { ascending: false })
                        .limit(120);

                    const quotePhones = new Set();
                    for (const om of (outMsgs || [])) {
                        const normOut = norm(om.content);
                        if (!normOut) continue;
                        if (normOut === normQuoted || (normQuoted.length >= 20 && (normOut.includes(normQuoted) || normQuoted.includes(normOut)))) {
                            const p = String(om.remote_jid || '').split('@')[0].replace(/\D/g, '');
                            if (p) quotePhones.add(p);
                        }
                    }
                    if (quotePhones.size === 1) {
                        resolvedPhone = Array.from(quotePhones)[0];
                        matchedByQuote = true;
                    }
                }

                if (!resolvedPhone && normPush.length >= 3) {
                    const { data: recentLeads } = await supabaseFallback
                        .from('campaign_leads')
                        .select('phone, lead_name, sent_at')
                        .eq('company_id', companyId)
                        .eq('status', 'sent')
                        .gte('sent_at', sinceIso)
                        .order('sent_at', { ascending: false })
                        .limit(150);

                    const nameMatches = new Map();
                    for (const rl of (recentLeads || [])) {
                        const normLead = norm(rl.lead_name);
                        if (!normLead || normLead === 'cliente') continue;
                        if (normLead === normPush || normLead.includes(normPush) || normPush.includes(normLead)) {
                            const p = String(rl.phone || '').replace(/\D/g, '');
                            if (p) nameMatches.set(p, rl.lead_name);
                        }
                    }
                    // Aborta se mais de 1 telefone tem o mesmo nome/substring
                    if (nameMatches.size === 1) {
                        const [[onlyPhone, onlyName]] = Array.from(nameMatches.entries());
                        resolvedPhone = onlyPhone;
                        resolvedName = onlyName;
                    }
                }

                if (resolvedPhone && resolvedPhone.length >= 10) {
                    const hydrated = leadTracker.upsertLeadContext(companyId, {
                        phone: resolvedPhone,
                        jid: `${resolvedPhone}@s.whatsapp.net`,
                        lid: matchedByQuote ? (lid || null) : null,
                        lead_name: resolvedName || pushName || null,
                        session_id: sessionId || null
                    });
                    // 🛡️ Nunca chamar link_identities permanente no DB baseado apenas em nome/substring!
                    if (lid && matchedByQuote) {
                        supabaseFallback.rpc('link_identities', {
                            p_lid: lid,
                            p_phone: `${resolvedPhone}@s.whatsapp.net`,
                            p_company_id: companyId
                        }).then(() => {}).catch(() => {});
                    }
                    return hydrated;
                }
            } catch {}
        }

        return null;
    },

    /**
     * Remove vínculo de campanha em RAM + Redis quando o usuário clica em STOP (encerrar campanha definitivamente).
     */
    revokeCampaignFromRam: (companyId, campaignId) => {
        if (!companyId || !campaignId) return 0;
        let cleared = 0;
        for (const [primaryKey, rec] of primaryStore.entries()) {
            if (rec.company_id === companyId && rec.campaign_id === campaignId) {
                rec.campaign_id = null;
                rec.campaign_name = null;
                rec.agent_id = null;
                rec.offer_context = null;
                rec.updated_at = new Date().toISOString();
                mirrorToRedisAsync(primaryKey, rec);
                cleared++;
            }
        }
        return cleared;
    },

    /**
     * Estatísticas leves para diagnóstico/healthcheck.
     */
    getStats: () => ({
        trackedLeadsInRam: primaryStore.size,
        indexedTrackingCodes: indexByTrackingCode.size
    })
};
