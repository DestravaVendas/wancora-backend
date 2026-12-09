import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI, Type } from "@google/genai";
import { whatsappGateway } from "../gateway/whatsappGateway.js";
import { aiStateStore } from "../ai/aiStateStore.js";
import { leadTracker } from "../tracking/leadTracker.js";
import { campaignOptoutService } from "../campaigns/campaignOptoutService.js";
import { updateLeadMemoryAsync } from "../ai/memorySummarizer.js";
import { callFallbackLLM } from "../ai/llmFallback.js";
import { getSessionId } from "../../controllers/whatsappController.js";
import { scheduleMeeting, handoffAndReport, checkAvailability, searchFiles, sendFile } from "../ai/agentTools.js";
import { Logger } from "../../utils/logger.js";
import { buildSystemPrompt } from "../../utils/promptBuilder.js";
import getRedisClient from "../redisClient.js";
import { EventEmitter } from "events";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// 🛡️ O antigo aiBus foi desativado em favor da Queue BullMQ (Redis)
// Mantido caso outras partes locais necessitem, mas core agora usa aiQueue.js
export const aiBus = new EventEmitter();

// 🛡️ Lock com TTL automático (Map<key, expiresAt>) — deadlock fisicamente impossível
const LOCK_TTL_MS = 90_000;
const processingLock = new Map();
// Fila leve de pendência por contato: se chegar msg enquanto a IA responde,
// acumula aqui e executa logo após o turno terminar (fim definitivo de CONCURRENCY_LOCK!)
const pendingAfterLock = new Map();

const isLockActive = (key) => {
    const entry = processingLock.get(key);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
        processingLock.delete(key);
        return false;
    }
    return true;
};

const acquireContactLock = (key) => {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    processingLock.set(key, { expiresAt: Date.now() + LOCK_TTL_MS, token });
    return token;
};

const releaseContactLock = (key, token) => {
    const current = processingLock.get(key);
    if (current && current.token === token) {
        processingLock.delete(key);
    }
};

const queuePendingForContact = (key, messageData) => {
    const existing = pendingAfterLock.get(key);
    if (existing) {
        const mergedContent = [existing.content, messageData.content].filter(Boolean).join('\n');
        const mergedIds = Array.from(new Set([
            ...(existing.batchedIds || [existing.whatsapp_id]),
            ...(messageData.batchedIds || [messageData.whatsapp_id])
        ].filter(Boolean)));
        pendingAfterLock.set(key, {
            ...messageData,
            content: mergedContent,
            batchedIds: mergedIds
        });
    } else {
        pendingAfterLock.set(key, { ...messageData });
    }
};

const aiInstances = new Map();
const botQuarantineMemory = new Map(); // Fallback em RAM para quarentena de outra IA/Bot (TTL 30 min)
const BOT_QUARANTINE_TTL_SEC = 30 * 60;

const setBotQuarantine = async (companyId, contactKey, reason) => {
    const key = `ai:bot_quarantine:${companyId}:${contactKey}`;
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            await redis.set(key, reason || 'bot', 'EX', BOT_QUARANTINE_TTL_SEC);
            return;
        } catch {}
    }
    botQuarantineMemory.set(key, { reason: reason || 'bot', expiresAt: Date.now() + BOT_QUARANTINE_TTL_SEC * 1000 });
};

const clearBotQuarantine = async (companyId, contactKey) => {
    const key = `ai:bot_quarantine:${companyId}:${contactKey}`;
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try { await redis.del(key); } catch {}
    }
    botQuarantineMemory.delete(key);
};

const getBotQuarantine = async (companyId, contactKey) => {
    const key = `ai:bot_quarantine:${companyId}:${contactKey}`;
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
        try {
            const val = await redis.get(key);
            return val || null;
        } catch {}
    }
    const entry = botQuarantineMemory.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
        botQuarantineMemory.delete(key);
        return null;
    }
    return entry.reason;
};

// Heurística para destravar quarentena apenas quando há sinal claro de humano real assumindo a conversa
const looksLikeHumanTakeover = (text) => {
    const raw = String(text || '').trim();
    if (!raw) return false;
    if (/^\[(Imagem|Arquivo|Vídeo|Áudio|Mídia)/i.test(raw)) return false;
    // Sinais explícitos de humano real falando
    const humanSignals = [
        /\b(sou\s+o|sou\s+a|aqui\s+[eé]\s+o|aqui\s+[eé]\s+a)\s+[a-záéíóúâêôãõç]+/i,
        /\b(dono|propriet[aá]rio|gerente|diretor|respons[aá]vel|s[oó]cio)\b/i,
        /\b(pode\s+(falar|mandar|ligar)|manda\s+aqui|fala\s+aqui|quem\s+[eé]|do\s+que\s+se\s+trata|sobre\s+o\s+que\s+[eé]|qual\s+o\s+assunto)\b/i,
        /\b(n[aã]o\s+tenho\s+interesse|agora\s+n[aã]o|pode\s+ligar|me\s+liga)\b/i
    ];
    if (humanSignals.some(rx => rx.test(raw))) return true;
    // Mensagem curta e informal sem cara de menu/catálogo (<= 55 chars, 1 linha, sem asteriscos de lista)
    if (raw.length <= 55 && !raw.includes('\n') && !raw.includes('*') && !/como\s+posso\s+ajudar/i.test(raw)) {
        return true;
    }
    return false;
};

// Helper de Atraso Humano
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const randomDelay = (min, max) => Math.floor(Math.random() * (max - min + 1) + min);

const wordOverlapRatio = (a, b) => {
    const tokenize = (s) => String(s || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3);
    const setA = new Set(tokenize(a));
    const setB = new Set(tokenize(b));
    if (setA.size < 4 || setB.size < 4) return 0;
    let common = 0;
    for (const w of setA) if (setB.has(w)) common++;
    return common / Math.max(setA.size, setB.size);
};

/**
 * 🤖 [ANTI-BOT / ANTI-IA GUARD — CAMADA 1 (0 TOKENS)]
 * Detecta mensagens automáticas de WhatsApp Business, URAs/menus (numéricos ou bullets),
 * catálogos automáticos, bots de captura, loops de repetição e padrões de outras IAs.
 * Retorna { isBot: boolean, reason: string | null }.
 */
export const detectAutomatedOrBotMessage = (text, isFirstUserTurn = false, recentTurns = []) => {
    const raw = String(text || '').trim();
    if (!raw) return { isBot: false, reason: null };
    const lower = raw.toLowerCase();

    // 1. Sinais explícitos de automação, URA, ausência, catálogo ou outra IA (qualquer turno)
    const explicitBotPatterns = [
        /mensagem\s+autom[aá]tica/i,
        /atendimento\s+autom[aá]tico/i,
        /assistente\s+virtual/i,
        /rob[oô]\s+de\s+atendimento/i,
        /sou\s+(a|o)\s+(assistente|ia|intelig[eê]ncia\s+artificial|bot)\b/i,
        /fora\s+do\s+hor[aá]rio\s+de\s+atendimento/i,
        /estamos\s+ausentes?\b/i,
        /nosso\s+hor[aá]rio\s+de\s+atendimento/i,
        /em\s+instantes\s+(um|nossa)\s+(atendente|equipe)/i,
        /aguarde\s+(um\s+momento|que\s+em\s+breve)/i,
        /digite\s+(o\s+n[uú]mero|a\s+op[cç][aã]o|1\b)/i,
        /escolha\s+uma\s+(das\s+)?op[cç][oõ]es/i,
        /selecione\s+(uma\s+op[cç][aã]o|o\s+setor)/i,
        /favor\s+responder\s+apenas\s+com/i,
        /desculpe,?\s*n[aã]o\s+entendi/i,
        /para\s+falar\s+com\s+(um\s+)?(atendente|humano|consultor)/i,
        /protocolo\s*(de\s+atendimento)?\s*[:#]\s*\d+/i,
        /avalie\s+(nosso|o)\s+atendimento/i,
        /vou\s+(repassar|encaminhar)\s+(o\s+)?seu\s+contato\s+[aà]\s+equipe/i,
        /vou\s+te\s+mostrar\s+(as|os)\s+.+\s+com\s+os\s+valores/i,
        /como\s+podemos\s+te\s+atender\s+hoje/i,
        /como\s+posso\s+ajudar\s+voc[eê]\s+hoje/i,
        /voc[eê]\s+quer\s+ver\s*:/i,
        /vi\s+que\s+seu\s+ddd\s+[eé]\s+de\s+outra\s+regi[aã]o/i,
        /^qual\s+[eé]\s+(o\s+)?seu\s+nome\??$/i,
        /sou\s+a\s+\w+,?\s+atendente\s+d[ao]\s+/i
    ];
    for (const rx of explicitBotPatterns) {
        if (rx.test(raw)) {
            return { isBot: true, reason: `explicit_bot_pattern:${rx.source.slice(0, 30)}` };
        }
    }

    // 2. Menu de opções URA (numérico "1 -", "1️⃣" OU lista de opções "* OPÇÃO", "• OPÇÃO", "- OPÇÃO")
    const lines = raw.split('\n');
    const numericMenuLines = lines.filter(line => /^\s*([1-9]\s*[-.)–]|[\u0031-\u0039]\uFE0F?\u20E3)\s+\S+/.test(line));
    if (numericMenuLines.length >= 2) {
        return { isBot: true, reason: `ura_numeric_menu:${numericMenuLines.length}_options` };
    }
    const bulletMenuLines = lines.filter(line => /^\s*([*•\-👉🔹▶️✅])\s+[A-ZÁÉÍÓÚÂÊÔÃÕÇ0-9]{2,}/.test(line));
    if (bulletMenuLines.length >= 2) {
        return { isBot: true, reason: `ura_bullet_menu:${bulletMenuLines.length}_options` };
    }

    // 3. Gafe de Loop / Repetição da outra IA (repetiu mesma estrutura de frase/menu nos últimos turnos)
    if (Array.isArray(recentTurns) && recentTurns.length > 0 && raw.length >= 25) {
        const recentUserTexts = recentTurns
            .filter(t => t.role === 'user' && t.text)
            .slice(-5)
            .map(t => String(t.text).trim());

        for (const prev of recentUserTexts) {
            if (prev.length >= 25 && wordOverlapRatio(raw, prev) >= 0.7) {
                return { isBot: true, reason: 'ai_loop_repetition' };
            }
        }
    }

    // 4. Rajada automática de mídia/catálogo sem legenda (ex: bot enviando 10 fotos de produtos)
    if (/^\[(Imagem|Arquivo|Vídeo|Mídia)/i.test(raw) && Array.isArray(recentTurns) && recentTurns.length > 0) {
        const lastUserMsgs = recentTurns.filter(t => t.role === 'user').slice(-2);
        const mediaBurst = lastUserMsgs.filter(t => /^\[(Imagem|Arquivo|Vídeo|Mídia)/i.test(String(t.text || ''))).length >= 1;
        const catalogLeadIn = lastUserMsgs.some(t => /mostrar|valores|cat[aá]logo|modelos|op[cç][oõ]es/i.test(String(t.text || '')));
        if (mediaBurst || catalogLeadIn) {
            return { isBot: true, reason: 'bot_catalog_media_burst' };
        }
    }

    // 5. Saudações automáticas típicas de WhatsApp Business / CRM na 1ª resposta do contato
    if (isFirstUserTurn) {
        const autoGreetingPatterns = [
            /seja\s+bem[- ]?vind[oa]\(?(a)?\)?\s+(à|ao|a)\b/i,
            /obrigad[oa]\s+por\s+entrar\s+em\s+contato/i,
            /agradecemos\s+(o\s+)?seu\s+contato/i,
            /estamos\s+muito\s+felizes\s+com\s+sua\s+mensagem/i,
            /serei\s+respons[aá]vel\s+pelo\s+seu\s+atendimento/i,
            /como\s+podemos\s+(te\s+)?ajudar(\s+hoje)?\??/i,
            /em\s+que\s+podemos\s+(te\s+)?ajudar/i,
            /bem[- ]?vind[oa]\s+ao\s+atendimento/i
        ];
        let hits = 0;
        for (const rx of autoGreetingPatterns) {
            if (rx.test(raw)) hits++;
        }
        if (hits >= 2 || (hits >= 1 && raw.length >= 55)) {
            return { isBot: true, reason: `business_auto_greeting:hits=${hits}` };
        }
        if (lower.includes('qual é seu nome') && (lower.includes('bem-vindo') || lower.includes('felizes com sua mensagem') || raw.length > 70)) {
            return { isBot: true, reason: 'bot_name_capture_greeting' };
        }
    }

    return { isBot: false, reason: null };
};

// ⏰ [TIME GUARDIAN PROTOCOL] — Horário Comercial Dinâmico
// Bloqueia respostas da IA avaliando as configurações salvas do Supabase no flow_config.
const isWithinBusinessHours = (agent) => {
    const config = agent?.flow_config?.business_hours;
    if (!config || config.enabled !== true) return true; // Libera se não configurado ou desligado

    const now = new Date();
    const tz = config.timezone || 'America/Sao_Paulo';
    
    try {
        const formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            hour: 'numeric',
            minute: 'numeric',
            hour12: false
        });
        
        const timeParts = formatter.format(now).split(':');
        const currentHours = parseInt(timeParts[0], 10);
        const h24 = currentHours === 24 ? 0 : currentHours;
        const currentMinutes = (h24 * 60) + (parseInt(timeParts[1], 10) || 0);
        
        const parseTime = (timeStr) => {
            const [h, m] = (timeStr || "00:00").split(':').map(n => parseInt(n, 10));
            return (h * 60) + (m || 0);
        };

        const startMinutes = parseTime(config.start || "08:00");
        const endMinutes = parseTime(config.end || "20:00");

        if (startMinutes <= endMinutes) {
             return currentMinutes >= startMinutes && currentMinutes < endMinutes;
        } else {
             // Caso a janela cruze a meia noite (ex: 22h as 04h)
             return currentMinutes >= startMinutes || currentMinutes < endMinutes;
        }
    } catch(e) {
        console.error("Erro no isWithinBusinessHours:", e);
        return true; 
    }
};

// --- DEFINIÇÃO DE TOOLS (SDK ESTÁVEL - COMPLETO) ---
const ALL_TOOLS = [
    {
        name: "transfer_to_human",
        description: "Transfere para humano. Use se cliente pedir, estiver irritado ou o assunto for complexo demais.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                summary: { type: Type.STRING, description: "Resumo da conversa até agora." },
                reason: { type: Type.STRING, description: "Motivo da transferência." }
            },
            required: ["summary", "reason"]
        }
    },
    {
        name: "search_files",
        description: "Busca arquivos ou documentos no Google Drive da empresa para responder dúvidas.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                query: { type: Type.STRING, description: "Termo de busca do arquivo." }
            },
            required: ["query"]
        }
    },
    {
        name: "send_file",
        description: "Envia um arquivo encontrado no Drive para o cliente.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                google_id: { type: Type.STRING, description: "ID do arquivo no Google Drive (obtido via search_files)." }
            },
            required: ["google_id"]
        }
    },
    {
        name: "check_availability",
        description: "ANTES de sugerir um horário para o cliente, use esta ferramenta para consultar a agenda e ver quais horários estão OCUPADOS em uma data específica.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                dateISO: { type: Type.STRING, description: "A data desejada em formato ISO 8601 (ex: 2026-02-25T00:00:00Z)." }
            },
            required: ["dateISO"]
        }
    },
    {
        name: "schedule_meeting",
        description: "Agenda uma reunião no calendário após confirmar o horário com o cliente. OBRIGATÓRIO: Use apenas a propriedade 'dateISO'.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                title: { type: Type.STRING, description: "Título do evento." },
                dateISO: { type: Type.STRING, description: "Data e hora exata acordada em formato ISO 8601 (ex: 2026-04-16T14:30:00). Nunca use propriedades 'date' e 'time' separadas." },
                description: { type: Type.STRING, description: "OBRIGATÓRIO: Crie um mini-dossiê/relatório rico. Inclua o problema relatado pelo cliente, dores identificadas, serviço desejado, nome da empresa (se houver) e o contexto que motivou o agendamento." }
            },
            required: ["title", "dateISO"]
        }
    }
];

// Factory com tratamento de erro e Fallback Global
const getAIClient = (apiKey) => {
    if (!apiKey || apiKey.trim().length < 10) return null;

    if (!aiInstances.has(apiKey)) {
        try {
            const instance = new GoogleGenAI({ apiKey });
            aiInstances.set(apiKey, instance);
        } catch (e) {
            console.error("❌ [SENTINEL] Erro ao instanciar GoogleGenAI:", e.message);
            return null;
        }
    }
    return aiInstances.get(apiKey);
};

const SESSION_TRIGGER_TYPES = new Set([
    'campaign_reply',
    'first_message_day',
    'first_message_ever',
    'keyword_exact',
    'keyword_contains'
]);

const FAREWELL_REGEX = /^(tchau|obrigad[oa]|valeu|at[eé]\s*(logo|mais|breve|amanh[aã])|bom\s*(dia|descanso|final\s*de\s*semana)|boa\s*(tarde|noite)|flw|falou|ok\s*obrigad[oa]|blz\s*obrigad[oa]|perfeito\s*obrigad[oa])[!.\s🙏👍]*$/i;

const matchAgent = (content, lead, lastMsgDate, agents, leadAuth = null, activeSession = null) => {
    if (!agents || agents.length === 0) return { agent: null, reason: 'no_agents_configured' };
    const cleanContent = content ? content.trim().toLowerCase() : '';

    // 0. Override explícito de Campanha / Autorização com Agente específico
    if (leadAuth?.authorized && leadAuth.agentId) {
        const pinnedAgent = agents.find(a => a.id === leadAuth.agentId);
        if (pinnedAgent) return { agent: pinnedAgent, reason: `campaign_agent_override (${leadAuth.campaignName || leadAuth.source})` };
    }

    // 0.05 Continuidade de Sessão Ativa (Primeiro Atendimento / Palavra-Chave / Campanha)
    // Mantém o mesmo agente respondendo até o lead se despedir, agendar, pedir humano ou humano assumir.
    if (activeSession?.agentId) {
        const sessionAgent = agents.find(a => a.id === activeSession.agentId);
        if (sessionAgent) {
            return { agent: sessionAgent, reason: `active_session_continuation (${activeSession.triggerType})` };
        }
    }

    // 0.1 Gatilho dedicado de Resposta de Campanha / Leads Autorizados
    if (leadAuth?.authorized) {
        const campaignAgent = agents.find(a => a.trigger_config?.type === 'campaign_reply');
        if (campaignAgent) return { agent: campaignAgent, reason: `campaign_reply (${leadAuth.source})` };
    }

    const exactMatch = agents.find(a => a.trigger_config?.type === 'keyword_exact' && a.trigger_config.keywords?.some(k => k.toLowerCase() === cleanContent));
    if (exactMatch) return { agent: exactMatch, reason: `keyword_exact: "${cleanContent}"` };

    const containsMatch = agents.find(a => a.trigger_config?.type === 'keyword_contains' && a.trigger_config.keywords?.some(k => cleanContent.includes(k.toLowerCase())));
    if (containsMatch) return { agent: containsMatch, reason: `keyword_contains` };

    const stageMatch = agents.find(a => a.trigger_config?.type === 'pipeline_stage' && a.trigger_config.stage_id === lead.pipeline_stage_id);
    if (stageMatch) return { agent: stageMatch, reason: `pipeline_stage: ${lead.pipeline_stage_id}` };

    const hasHistory = !!lastMsgDate;

    if (!hasHistory) {
        const firstEver = agents.find(a => a.trigger_config?.type === 'first_message_ever');
        if (firstEver) return { agent: firstEver, reason: 'first_message_ever' };
    }

    const hoursSinceLast = hasHistory ? (Date.now() - new Date(lastMsgDate).getTime()) / (1000 * 60 * 60) : 99999;
    if (hoursSinceLast >= 24) {
        const firstDay = agents.find(a => a.trigger_config?.type === 'first_message_day');
        if (firstDay) return { agent: firstDay, reason: 'first_message_day' };
    }

    // 🛡️ [FIX CRÍTICO] Fallback padrão SÓ aciona agentes configurados como 'all_messages' (ou sem regra restritiva).
    // Um agente com is_default=true e trigger_config.type='campaign_reply' (ou keyword/first_message) NUNCA fura a regra!
    const isCatchAll = (a) => !a.trigger_config?.type || a.trigger_config.type === 'all_messages';
    const defaultAgent = agents.find(a => a.is_default && isCatchAll(a)) || agents.find(a => isCatchAll(a));
    if (defaultAgent) return { agent: defaultAgent, reason: 'default_fallback' };

    return { agent: null, reason: 'no_match_found' };
};

// 🛡️ NOVO GATILHO DIRETO (Sem Memory-Limit)
// Acionada exclusivamente pelo aiWorker (BullMQ) para processamento resiliente.
export const internalProcessAI = async (messageData) => {
    let { whatsapp_id: id, content, remote_jid, company_id, from_me, message_type, transcription, created_at, session_id: msgSessionId, push_name: pushName, tracking_code: trackingCode } = messageData;
    const originalRemoteJid = remote_jid;
    const originalLid = remote_jid?.includes('@lid') ? remote_jid : null;

    console.log(`[INFO] [SENTINEL LIVE] Processando msg=${id}${trackingCode ? ` trk=${trackingCode}` : ''} jid=${remote_jid}`);

    // 🛡️ [TRAVA HUMANA IMEDIATA + CIRCUIT-BREAKER API KEY] Checa estado ANTES de qualquer processamento
    const [initialPause, keyBroken] = await Promise.all([
        aiStateStore.isAIPaused(company_id, remote_jid).catch(() => ({ paused: false })),
        aiStateStore.isKeyInvalid(company_id).catch(() => false)
    ]);
    if (initialPause.paused) {
        return;
    }
    if (keyBroken) {
        console.warn(`[WARN] [SENTINEL] Circuit-breaker ativo (API Key inválida) para empresa ${company_id}.`);
        return;
    }

    // 🛡️ [CONCURRENCY LOCK SEM ERRO] Se o mesmo lead já está em processamento,
    // enfileira a mensagem em memória para execução imediata ao fim do turno (ZERO CONCURRENCY_LOCK / ZERO VÁCUO)
    const rawDigitsForLock = String(remote_jid || '').split('@')[0].replace(/\D/g, '');
    const canonicalLockPhone = (rawDigitsForLock.startsWith('55') && rawDigitsForLock.length === 13 && rawDigitsForLock[4] === '9')
        ? rawDigitsForLock.slice(0, 4) + rawDigitsForLock.slice(5)
        : rawDigitsForLock;
    const lockKey = `${company_id}:${canonicalLockPhone || remote_jid}`;

    if (isLockActive(lockKey)) {
        queuePendingForContact(lockKey, messageData);
        console.log(`[INFO] [SENTINEL] Lead ${canonicalLockPhone || remote_jid} já em turno ativo. Mensagem enfileirada para continuação imediata.`);
        return;
    }
    const lockToken = acquireContactLock(lockKey);

    try {
        // O [TIME GUARDIAN] foi movido mais para baixo após sabermos qual agente deu match.

        // Tratamento de Mídias (Visão IA) — preserva texto consolidado se o lote tiver texto + mídia
        if (['image', 'video', 'document', 'sticker'].includes(message_type)) {
            const mediaNotice = "[Mídia recebida. A IA não consegue visualizar este arquivo de mídia. Diga ao usuário de forma amigável e simpática que não consegue ver o que ele enviou, e peça para descrever em áudio ou texto]";
            const cleanText = String(content || '').trim();
            if (!cleanText || cleanText === '[Imagem enviada pelo cliente]' || /^\[Arquivo \(.+\) enviado pelo cliente\]$/.test(cleanText)) {
                content = mediaNotice;
            } else {
                content = `${cleanText}\n${mediaNotice}`;
            }
        }

        // 🛡️ [ESTABILIDADE] Bloqueio de mensagens vazias ou não descriptografadas
    if (!content && !transcription) {
        return;
    }

    const msgTime = new Date(created_at).getTime();
    const msgAgeSeconds = (Date.now() - msgTime) / 1000;
    // Jobs de recovery podem retomar conversas no vácuo de até 12h; reanálise manual de campanha não tem limite de 24h!
    const maxAgeSeconds = messageData.is_recovery ? (12 * 60 * 60) : 180;
    if (!messageData.is_reanalyze && msgAgeSeconds > maxAgeSeconds) {
        return;
    }

    let searchPhone = remote_jid.split('@')[0].replace(/\D/g, '');
    
    // 🛡️ CORREÇÃO DE LID: Primeiro tenta LeadTracker O(1) em RAM, depois identity_map no Supabase
    if (remote_jid.includes('@lid')) {
        const fastLidTrack = await leadTracker.resolveFast(company_id, { lid: remote_jid, trackingCode });
        if (fastLidTrack?.jid && !fastLidTrack.jid.includes('@lid')) {
            remote_jid = fastLidTrack.jid;
            searchPhone = remote_jid.split('@')[0].replace(/\D/g, '');
        } else {
            try {
                const { data: idMap } = await supabase.from('identity_map')
                    .select('phone_jid')
                    .eq('company_id', company_id)
                    .eq('lid_jid', remote_jid)
                    .maybeSingle();
                    
                if (idMap && idMap.phone_jid) {
                    searchPhone = idMap.phone_jid.split('@')[0].replace(/\D/g, '');
                    remote_jid = idMap.phone_jid;
                    leadTracker.upsertLeadContext(company_id, {
                        lid: originalLid,
                        jid: remote_jid,
                        phone: searchPhone,
                        session_id: msgSessionId
                    });
                } else {
                    // 🔍 [RASTREAMENTO INTELIGENTE] Identifica lead @lid desconhecido via mensagem citada, horário e nome do perfil
                    const fuzzyTracked = await leadTracker.resolveByMessageOrProfile(company_id, {
                        sessionId: msgSessionId,
                        quotedText: messageData.quoted_content || messageData.quotedText || null,
                        pushName,
                        lid: originalLid
                    });
                    if (fuzzyTracked && (fuzzyTracked.jid || fuzzyTracked.phone)) {
                        remote_jid = fuzzyTracked.jid || `${fuzzyTracked.phone}@s.whatsapp.net`;
                        searchPhone = String(fuzzyTracked.phone || remote_jid.split('@')[0]).replace(/\D/g, '');
                        console.log(`🎯 [SENTINEL] LID ${originalLid} identificado por correspondência inteligente -> ${searchPhone} (${fuzzyTracked.lead_name || pushName || 'Lead'})`);
                    }
                }
            } catch (e) {
                console.warn(`[WARN] [SENTINEL] Falha ao resolver LID ${remote_jid}: ${e.message}`);
            }
        }
    }

    const contactKey = aiStateStore.normalizeContactKey(remote_jid);
    const phone = searchPhone;

    // 🧠 [PISTA 1 — LOOKUP O(1) LEAD TRACKER + ESTADO]
    // Carrega em paralelo: LeadTracker O(1) + Memória + Config/Agentes + Turnos + Passe Campanha + Sessão Ativa
    const [trackedLead, leadMemory, companyAICfg, recentTurns, rawLeadAuth, activeSession] = await Promise.all([
        leadTracker.resolveFast(company_id, {
            jid: remote_jid,
            lid: originalLid,
            phone,
            leadId: messageData.lead_id,
            trackingCode
        }),
        aiStateStore.getLeadMemory(company_id, contactKey),
        aiStateStore.getCompanyAIConfig(company_id),
        aiStateStore.getRecentTurns(company_id, contactKey),
        aiStateStore.getLeadAuthorization(company_id, contactKey),
        aiStateStore.getActiveAgentSession(company_id, contactKey)
    ]);

    // 🎯 Se Redis caiu ou o passe não veio dele, reconstrói instantaneamente do LeadTracker em RAM!
    let leadAuth = rawLeadAuth?.authorized
        ? rawLeadAuth
        : ((trackedLead?.campaign_id || trackedLead?.agent_id) && trackedLead?.ai_authorized !== false
            ? {
                authorized: true,
                source: trackedLead.source || 'campaign',
                campaignId: trackedLead.campaign_id,
                campaignName: trackedLead.campaign_name || 'Campanha',
                agentId: trackedLead.agent_id || null,
                offerContext: trackedLead.offer_context || ''
            }
            : rawLeadAuth);

    // 🔄 [COLD-START / CAMPANHAS ANTERIORES] Se não há passe em RAM/Redis (ex: restart do servidor ou TTL antigo),
    // consulta o último registro de campanha ativa no Supabase para garantir que a IA NUNCA deixe um lead sem resposta!
    const isGroup = String(remote_jid || '').endsWith('@g.us');
    if (!leadAuth?.authorized && phone && !isGroup) {
        try {
            const pVariants = campaignOptoutService.normalizePhoneVariants(phone);
            if (pVariants.length > 0) {
                const { data: recentCampLead } = await supabase
                    .from('campaign_leads')
                    .select('campaign_id, campaigns!inner(id, name, status, ai_active, enable_ai_followup, followup_agent_id, message_template)')
                    .eq('company_id', company_id)
                    .in('phone', pVariants)
                    .eq('status', 'sent')
                    .order('sent_at', { ascending: false })
                    .limit(1)
                    .maybeSingle();

                const camp = Array.isArray(recentCampLead?.campaigns) ? recentCampLead.campaigns[0] : recentCampLead?.campaigns;
                if (camp && camp.ai_active !== false && camp.enable_ai_followup !== false && !['stopped', 'cancelled'].includes(camp.status)) {
                    leadAuth = {
                        authorized: true,
                        source: 'campaign',
                        campaignId: camp.id,
                        campaignName: camp.name || 'Campanha',
                        agentId: camp.followup_agent_id || null,
                        offerContext: camp.message_template || ''
                    };
                    leadTracker.upsertLeadContext(company_id, {
                        phone,
                        jid: `${phone}@s.whatsapp.net`,
                        campaign_id: camp.id,
                        campaign_name: camp.name || 'Campanha',
                        agent_id: camp.followup_agent_id || null,
                        ai_authorized: true,
                        source: 'campaign',
                        offer_context: camp.message_template || ''
                    });
                    aiStateStore.authorizeLead(company_id, phone, {
                        source: 'campaign',
                        campaignId: camp.id,
                        campaignName: camp.name || 'Campanha',
                        agentId: camp.followup_agent_id || null,
                        offerContext: camp.message_template || '',
                        ttlSeconds: 365 * 86400
                    }).catch(() => {});
                }
            }
        } catch {}
    }

    // 🔒 [DEFESA EM PROFUNDIDADE — WHITELIST]
    if ((companyAICfg.aiConfig?.listening_mode || 'open') === 'whitelist_only' && !leadAuth?.authorized) {
        return;
    }

    // 🟢/🔴 [ESTADO REAL DA CAMPANHA + MATERIAIS + OPT-OUT]
    // A IA SEMPRE responde enquanto ai_active !== false (mesmo se pausada, na pausa anti-ban de 5 min ou pós-cadência).
    // Só para de responder quando o usuário clicou em STOP (ai_active === false / status === 'stopped').
    let campaignRuntime = null;
    if (leadAuth?.campaignId) {
        try {
            const { data: campRow } = await supabase
                .from('campaigns')
                .select('id, name, status, ai_active, ai_materials, optout_config')
                .eq('id', leadAuth.campaignId)
                .eq('company_id', company_id)
                .maybeSingle();

            if (campRow) {
                campaignRuntime = { kind: 'campaign', ...campRow };
            } else {
                const { data: flowRow } = await supabase
                    .from('campaign_flows')
                    .select('id, name, status, ai_active, ai_materials, optout_config')
                    .eq('id', leadAuth.campaignId)
                    .eq('company_id', company_id)
                    .maybeSingle();
                if (flowRow) campaignRuntime = { kind: 'flow', ...flowRow };
            }
        } catch {}

        if (campaignRuntime && (campaignRuntime.ai_active === false || campaignRuntime.status === 'stopped')) {
            console.log(`🔴 [SENTINEL] Campanha "${campaignRuntime.name}" está ENCERRADA (STOP). IA silenciada para ${contactKey}.`);
            supabase.from('messages')
                .update({ ai_processed: true, ai_error: 'CAMPAIGN_STOPPED' })
                .in('whatsapp_id', processedIds)
                .eq('company_id', company_id)
                .then()
                .catch(() => {});
            return;
        }
    }

    // 🚫 [LISTA DE CANCELADOS / OPT-OUT]
    // Se o lead recusou antes: ignora mensagens passivas ("ok", "valeu"), mas REATIVA automaticamente se demonstrar interesse explícito!
    const activeOptout = await campaignOptoutService.getActiveOptout(company_id, phone, {
        campaignId: campaignRuntime?.kind === 'campaign' ? campaignRuntime.id : null,
        flowId: campaignRuntime?.kind === 'flow' ? campaignRuntime.id : null
    });
    if (activeOptout) {
        if (campaignOptoutService.looksLikeExplicitInterest(content)) {
            await campaignOptoutService.reactivateOptedOutLead(company_id, phone, {
                campaignId: activeOptout.campaign_id,
                flowId: activeOptout.flow_id
            });
            console.log(`♻️ [SENTINEL] Lead ${contactKey} estava na Lista de Cancelados mas demonstrou INTERESSE EXPLÍCITO! Reativado automaticamente.`);
        } else {
            console.log(`🔇 [SENTINEL] Lead ${contactKey} na Lista de Cancelados (Opt-Out) sem sinal de interesse. Ignorando com 0 tokens.`);
            supabase.from('messages')
                .update({ ai_processed: true, ai_error: 'OPTOUT_IGNORED' })
                .eq('whatsapp_id', id)
                .eq('company_id', company_id)
                .then()
                .catch(() => {});
            return;
        }
    }

    const resolvedLeadName = trackedLead?.lead_name || leadMemory.leadName || pushName || phone || 'Cliente';
    const lead = {
        id: trackedLead?.lead_id || messageData.lead_id || null,
        name: resolvedLeadName,
        owner_id: trackedLead?.owner_id || null,
        pipeline_stage_id: trackedLead?.pipeline_stage_id || null
    };

    console.log(`[INFO] [SENTINEL] Lead=${resolvedLeadName} (${contactKey}) | Campanha=${leadAuth?.campaignName || 'organico'} | Trk=${trackedLead?.last_tracking_code || trackingCode || '-'}`);

    let userMessage = content;
    let activeTranscription = transcription;

    // Busca transcrição APENAS no Redis (nunca lê tabela `messages`)
    if ((message_type === 'audio' || message_type === 'ptt') && !activeTranscription) {
        activeTranscription = await aiStateStore.getTranscript(id);
    }

    if ((message_type === 'audio' || message_type === 'ptt') && activeTranscription && !String(userMessage || '').includes('[Áudio Transcrito]')) {
        userMessage = `[Áudio Transcrito]: ${activeTranscription}`;
    } else if ((message_type === 'audio' || message_type === 'ptt') && !activeTranscription && !String(userMessage || '').trim()) {
        userMessage = `[O cliente enviou um áudio. A transcrição não está disponível no momento. Responda empaticamente pedindo que reenvie ou explique por texto.]`;
    } else if (message_type === 'image' && !userMessage) {
        userMessage = `[Imagem Enviada pelo Usuário]`;
    }

    if (!userMessage) {
        console.log("   ❌ Bloqueio: Mensagem vazia ou não descriptografada.");
        return;
    }

    // 🛡️ Filtra agentes vinculados a instâncias específicas (usando cache Redis)
    const activeAgents = (companyAICfg.agents || []).filter(a => {
        if (!a.instance_ids || a.instance_ids.length === 0) return true;
        return a.instance_ids.includes(msgSessionId);
    });
    const lastMsgDate = leadMemory.lastInteractionAt || null;
    const companyConfig = companyAICfg.aiConfig;

    // Se houver algum agente com gatilho `pipeline_stage`, consulta apenas `pipeline_stage_id` (leve)
    const hasStageTrigger = activeAgents.some(a => a.trigger_config?.type === 'pipeline_stage');
    if (hasStageTrigger) {
        const { data: stageRow } = await supabase
            .from('leads')
            .select('id, pipeline_stage_id, owner_id')
            .eq('company_id', company_id)
            .eq('phone', phone)
            .maybeSingle();
        if (stageRow) {
            lead.id = stageRow.id;
            lead.pipeline_stage_id = stageRow.pipeline_stage_id;
            lead.owner_id = stageRow.owner_id;
        }
    }

    const { agent, reason } = matchAgent(userMessage, lead, lastMsgDate, activeAgents, leadAuth, activeSession);
    if (!agent) {
        console.log("   ❌ Bloqueio: Nenhum agente deu Match.");
        return;
    }

    let sessionShouldClose = false;

    // ⏰ [TIME GUARDIAN] Verificação dinâmica de horário comercial
    if (!isWithinBusinessHours(agent)) {
        const now = new Date().toLocaleTimeString('pt-BR', { timeZone: agent?.flow_config?.business_hours?.timezone || 'America/Sao_Paulo' });
        console.log(`   🌙 [TIME GUARDIAN] Bloqueio: Fora do horário configurado do Agente ${agent.name}. Hora atual: ${now}.`);
        return;
    }

    // 🛑 [STOP WORDS DETERMINÍSTICO] Se o cliente digitou uma palavra de parada configurada no agente,
    // pausa a IA e aciona handoff imediato SEM depender do LLM.
    const stopWords = Array.isArray(agent.stop_words)
        ? agent.stop_words.map(w => String(w || '').trim().toLowerCase()).filter(Boolean)
        : [];
    const normalizedUserText = String(userMessage || '').toLowerCase();
    const matchedStopWord = stopWords.find(sw => normalizedUserText.includes(sw));

    if (matchedStopWord) {
        console.log(`   🛑 [STOP WORD] Palavra "${matchedStopWord}" detectada para agente ${agent.name}. Pausando IA e transferindo para humano.`);
        await aiStateStore.pauseAI(company_id, contactKey, `stop_word:${matchedStopWord}`);
        const reportingPhones = agent.tools_config?.reporting_phones || [];
        await handoffAndReport(
            company_id,
            lead.id,
            remote_jid,
            `Cliente solicitou atendimento humano via palavra-chave "${matchedStopWord}". Mensagem: "${String(userMessage).slice(0, 300)}"`,
            `stop_word: ${matchedStopWord}`,
            reportingPhones
        ).catch(() => {});

        // handoffAndReport já avisa o cliente e notifica os responsáveis (sem envio duplicado)
        const processedIdsStop = Array.isArray(messageData.batchedIds) && messageData.batchedIds.length > 0
            ? Array.from(new Set([...messageData.batchedIds, id].filter(Boolean)))
            : [id];
        await supabase.from('messages')
            .update({ ai_processed: true, ai_error: null })
            .in('whatsapp_id', processedIdsStop)
            .eq('company_id', company_id);
        return;
    }

    // 🎙️ [TRANSCRIPTION GUARD] Respeita explicitamente agent.transcription_enabled === false
    if ((message_type === 'audio' || message_type === 'ptt') && agent.transcription_enabled === false) {
        userMessage = '[O cliente enviou um áudio, mas a transcrição de áudio está desativada para este agente. Peça educadamente que o cliente envie a mensagem por texto.]';
    }

    console.log(`   🚀 Agente Acionado: ${agent.name} (${reason})`);
    Logger.info('sentinel', `Agente: ${agent.name}`, { lead: phone, trigger: reason }, company_id);

        // 🛡️ [KEY RESOLVER] Prioridade: DB (se preenchida) > API_KEY env > GEMINI_API_KEY env
        // String vazia no banco é ignorada (tratada como não configurada)
        const dbApiKey = (companyConfig?.apiKey || '').trim();
        const envKey1  = (process.env.API_KEY || '').trim();
        const envKey2  = (process.env.GEMINI_API_KEY || '').trim();

        let activeApiKey = dbApiKey || envKey1 || envKey2;
        
        // 🔍 [DIAGNÓSTICO] Log de qual chave está sendo usada (não expõe a chave completa)
        const keySource = dbApiKey ? 'DB (ai_config)' : envKey1 ? 'ENV: API_KEY' : envKey2 ? 'ENV: GEMINI_API_KEY' : 'NENHUMA';
        const keyPreview = activeApiKey ? `${activeApiKey.slice(0, 6)}...${activeApiKey.slice(-4)}` : 'N/A';
        console.log(`   🔑 [KEY] Fonte: ${keySource} | Preview: ${keyPreview}`);

        if (!activeApiKey) {
            console.warn(`   ❌ Bloqueio: Nenhuma API Key configurada para empresa ${company_id}`);
            return;
        }


        // 🧠 [MEMÓRIA DE TURNOS IMEDIATOS — REDIS + FALLBACK O(1) LEAD TRACKER RAM]
        // Calculado antes do Anti-Bot Guard para manter precisão mesmo se o Redis estiver offline!
        const effectiveRecentTurns = (recentTurns && recentTurns.length > 0)
            ? recentTurns
            : (Array.isArray(trackedLead?.last_messages)
                ? trackedLead.last_messages
                    .filter(m => m.content && m.whatsapp_id !== id)
                    .slice(-12)
                    .map(m => ({ role: m.direction === 'out' ? 'model' : 'user', text: m.content }))
                : []);

        // 🤖 [ANTI-BOT / ANTI-IA GUARD — CAMADA 1 & QUARENTENA (0 TOKENS)]
        // Verifica antes de gastar cota do Gemini se a mensagem é saudação automática, URA, loop ou outra IA.
        const isFirstUserTurn = effectiveRecentTurns.filter(t => t.role === 'user').length === 0;
        const botCheck = detectAutomatedOrBotMessage(userMessage, isFirstUserTurn, effectiveRecentTurns);
        if (botCheck.isBot) {
            console.log(`   🤖 [ANTI-IA GUARD] Robô/outra IA detectada (${botCheck.reason}) para ${contactKey}. Ativando quarentena 30min (0 tokens) aguardando humano real.`);
            await setBotQuarantine(company_id, contactKey, botCheck.reason);
            supabase.from('messages')
                .update({ ai_processed: true, ai_error: 'BOT_DETECTED' })
                .eq('whatsapp_id', id)
                .eq('company_id', company_id)
                .then()
                .catch(() => {});
            return;
        }

        // 🛡️ [QUARENTENA ANTI-IA] Se esta conversa foi marcada como outra IA/bot recentemente,
        // economiza 100% dos tokens e só destrava quando chegar sinal claro de humano real assumindo.
        const quarantineReason = await getBotQuarantine(company_id, contactKey);
        if (quarantineReason) {
            if (looksLikeHumanTakeover(userMessage)) {
                console.log(`   👤 [ANTI-IA GUARD] Sinal de humano real detectado em ${contactKey}. Encerrando quarentena (${quarantineReason}).`);
                await clearBotQuarantine(company_id, contactKey);
            } else {
                console.log(`   🔇 [ANTI-IA QUARENTENA] Contato ${contactKey} em quarentena (${quarantineReason}). Ignorando com 0 tokens até humano real assumir.`);
                supabase.from('messages')
                    .update({ ai_processed: true, ai_error: 'BOT_DETECTED' })
                    .eq('whatsapp_id', id)
                    .eq('company_id', company_id)
                    .then()
                    .catch(() => {});
                return;
            }
        }

        // 🛡️ MODEL SELECTOR POR NÍVEL DO AGENTE (Custo × Benefício — Stable Nov/2026)
        // Prioridade: agent.model (se válido) > default por nível (junior/pleno/senior) > companyConfig.model
        const MODEL_BY_LEVEL = {
            junior: 'gemini-3.5-flash-lite',
            pleno: 'gemini-3.6-flash',
            senior: 'gemini-3.8-flash'
        };
        const INVALID_OR_DEPRECATED = /preview|gemini-1\.5|gemini-2\.0|gemini-2\.5/i;
        const pickValidModel = (m) => (m && !INVALID_OR_DEPRECATED.test(m) ? m : null);

        const levelDefault = MODEL_BY_LEVEL[agent.level] || 'gemini-3.6-flash';
        let activeModel = pickValidModel(agent.model) || levelDefault || pickValidModel(companyConfig?.model) || 'gemini-3.6-flash';
        const fallbackLiteModel = activeModel === 'gemini-3.5-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-3.5-flash-lite';

        const ai = getAIClient(activeApiKey);
        if (!ai) return;

        // 🧠 [HISTÓRICO DE TURNOS PARA O GEMINI]
        let chatHistory = [];
        if (effectiveRecentTurns.length > 0) {
            const rawHistory = effectiveRecentTurns.map(t => ({
                role: t.role === 'model' ? 'model' : 'user',
                parts: [{ text: t.text }]
            }));
            const firstUserIndex = rawHistory.findIndex(msg => msg.role === 'user');
            if (firstUserIndex !== -1) {
                chatHistory = rawHistory.slice(firstUserIndex);
            }
        }

        let systemInstruction = buildSystemPrompt(agent);
        // RAG REAL: injeta o conteúdo extraído (extracted_text) dos documentos anexados na Base de Conhecimento
        const MAX_DOC_CHARS = 8000;
        const MAX_TOTAL_KNOWLEDGE_CHARS = 24000;
        let totalKnowledgeChars = 0;
        const textFilesKnowledge = (agent.knowledge_config?.text_files || []).map((f) => {
            if (!f) return '';
            const extracted = typeof f.extracted_text === 'string' ? f.extracted_text.trim() : '';
            if (extracted && totalKnowledgeChars < MAX_TOTAL_KNOWLEDGE_CHARS) {
                const remaining = MAX_TOTAL_KNOWLEDGE_CHARS - totalKnowledgeChars;
                const slice = extracted.slice(0, Math.min(MAX_DOC_CHARS, remaining));
                totalKnowledgeChars += slice.length;
                return `=== DOCUMENTO: ${f.name} ===\n${slice}\n=== FIM DO DOCUMENTO ===`;
            }
            return `Documento: ${f.name} (referência: ${f.url || 'sem link'})`;
        }).filter(Boolean).join('\n\n');
        const mediaFilesKnowledge = agent.knowledge_config?.media_files?.map(f => `Mídia (${f.type || 'arquivo'}): ${f.name}${f.caption ? ` (${f.caption})` : ''} - Link: ${f.url}`).join('\n') || '';
        const filesKnowledge = [textFilesKnowledge, mediaFilesKnowledge].filter(Boolean).join('\n\n');

        // Consciência Temporal (Dia da semana + Data completa)
        const agora = new Date();
        const fusoHorario = agent?.flow_config?.business_hours?.timezone || 'America/Sao_Paulo';
        const dataCompleta = agora.toLocaleDateString('pt-BR', {
            timeZone: fusoHorario, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
        });
        const horaCompleta = agora.toLocaleTimeString('pt-BR', { timeZone: fusoHorario });

        // 🛡️ [ISOLAMENTO CRÍTICO + MEMÓRIA RESUMIDA DO LEAD]
        const memoryBlock = leadMemory.summary
            ? `\n[MEMÓRIA RESUMIDA DO LEAD]\nID/Telefone: ${contactKey}\nNome: ${lead.name}\nResumo dos fatos principais: ${leadMemory.summary}`
            : `\n[MEMÓRIA RESUMIDA DO LEAD]\nID/Telefone: ${contactKey}\nNome: ${lead.name}\nResumo: Primeiro contato registrado na memória.`;

        systemInstruction += `\n\n[DIRETRIZ DE ISOLAMENTO]\nVocê está em uma conversa PRIVADA e ISOLADA com o cliente "${lead.name}".\nNUNCA mencione outros clientes ou misture contextos.\nTrate esta conversa como uma bolha única.`;
        systemInstruction += memoryBlock;
        if (leadAuth?.authorized && (leadAuth.source === 'campaign' || leadAuth.source === 'campaign_cadence' || leadAuth.source === 'flow') && leadAuth.offerContext) {
            systemInstruction += `\n[CONTEXTO DA CAMPANHA ENVIADA]\nVocê acabou de abordar este lead através da campanha "${leadAuth.campaignName || 'Campanha'}".\nMensagem exata enviada no disparo: "${leadAuth.offerContext}"\nDê continuidade natural a esta oferta com base na resposta do cliente.`;
        }

        const campaignMaterials = Array.isArray(campaignRuntime?.ai_materials) ? campaignRuntime.ai_materials : [];
        if (campaignMaterials.length > 0) {
            const matList = campaignMaterials
                .map(m => `- ID: "${m.id}" | Título: "${m.title}" | Tipo: ${m.type}${m.fileName ? ` (${m.fileName})` : ''} | Quando enviar: ${m.trigger_hint || 'quando o cliente solicitar este material'}`)
                .join('\n');
            systemInstruction += `\n\n[MATERIAIS E ARQUIVOS DA CAMPANHA SOB DEMANDA]\nVocê tem os seguintes materiais prontos desta campanha (incluindo arquivos HTML, PDF, imagens, vídeos, áudios ou links):\n${matList}\nREGRA: Sempre que o cliente pedir apresentação, orçamento, catálogo, link ou qualquer item acima, chame imediatamente a ferramenta \`send_campaign_material\` passando o \`material_id\` exato e confirme de forma natural ao cliente.`;
        }

        const optoutCfg = campaignRuntime?.optout_config || {};
        const refusalDetectedNow = campaignOptoutService.detectRefusalOrDisinterest(userMessage);
        if (refusalDetectedNow && optoutCfg.enabled !== false) {
            // Ação imediata anti-ban: já cancela cadências futuras, registra na Lista de Cancelados e envia material de despedida se configurado
            const activeSessRefusal = msgSessionId || await getSessionId(company_id);
            await campaignOptoutService.markLeadOptedOut({
                companyId: company_id,
                campaignId: campaignRuntime?.kind === 'campaign' ? campaignRuntime.id : null,
                flowId: campaignRuntime?.kind === 'flow' ? campaignRuntime.id : null,
                leadId: lead.id,
                phone,
                leadName: lead.name,
                reason: 'not_interested',
                lastMessage: userMessage,
                optoutConfig: optoutCfg,
                sessionId: activeSessRefusal,
                remoteJid: remote_jid
            }).catch(() => {});
            sessionShouldClose = true;
            systemInstruction += `\n\n[ALERTA CRÍTICO ANTI-BAN — RECUSA DETECTADA]\nO cliente acabou de recusar ou demonstrar falta de interesse.\nREGRA ABSOLUTA:\n- NÃO insista, NÃO tente reverter, NÃO faça NENHUMA pergunta de continuidade.\n- Responda em NO MÁXIMO 1 frase curta, leve e educada agradecendo e se despedindo (ex: "Perfeito, agradeço pelo retorno! Fico à disposição se precisar no futuro. Tenha um ótimo dia!").\n- O sistema já encerrou as cadências e registrou na Lista de Cancelados automaticamente.`;
        } else if (optoutCfg.enabled !== false) {
            systemInstruction += `\n\n[PROTOCOLO ANTI-BAN, ZERO INSISTÊNCIA & LISTA DE CANCELADOS]\n- Seja consultivo, leve e NÃO invasivo. Nunca pressione nem faça perguntas insistentes após sinais de desinteresse.\n- Se o cliente disser claramente que NÃO tem interesse, pedir para não receber mais mensagens ou recusar a oferta:\n  1. Chame OBRIGATORIAMENTE a ferramenta \`mark_lead_not_interested\` com o motivo.\n  2. Despeça-se em 1 frase curta e educada, SEM fazer novas perguntas${optoutCfg.farewell_instruction ? ` (orientação: ${optoutCfg.farewell_instruction})` : ''}${optoutCfg.send_farewell_material ? ' — o material/link de despedida será enviado automaticamente pela ferramenta.' : '.'}\n- Quando o cliente demonstrar INTERESSE REAL qualificado (pedir proposta, orçamento, agendamento ou falar com especialista), comunique claramente o transbordo humano antes de acionar \`transfer_to_human\`.`;
        }
        if (agent.tools_config?.crm_integration) {
            const { data: crmLead } = await supabase
                .from('leads')
                .select('name, email, tags, value_potential, notes, status, pipeline_stages(name)')
                .eq('company_id', company_id)
                .eq('phone', phone)
                .maybeSingle();
            if (crmLead) {
                const stageName = crmLead.pipeline_stages?.name || 'Não definida';
                systemInstruction += `\n[DADOS DO LEAD NO CRM]\nEtapa do Funil: ${stageName}\nTags: ${(crmLead.tags || []).join(', ') || 'nenhuma'}\nValor Potencial: ${crmLead.value_potential ? `R$ ${crmLead.value_potential}` : 'não informado'}\nNotas: ${crmLead.notes || 'sem notas'}`;
            }
        }
        systemInstruction += `\n[CONTEXTO ATUAL]\nCliente: ${lead.name}\nHoje é: ${dataCompleta} às ${horaCompleta}\n${filesKnowledge}`;

        // Tools extras de Campanha (Materiais sob demanda + Lista de Cancelados/Opt-Out) disponíveis para todos os níveis
        const campaignExtraTools = [];
        if (campaignMaterials.length > 0) {
            campaignExtraTools.push({
                name: 'send_campaign_material',
                description: 'Envia diretamente ao lead pelo WhatsApp um arquivo (HTML, PDF, imagem, vídeo, áudio) ou link configurado nos materiais desta campanha.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        material_id: { type: Type.STRING, description: 'O ID exato do material listado em [MATERIAIS E ARQUIVOS DA CAMPANHA SOB DEMANDA].' },
                        custom_caption: { type: Type.STRING, description: 'Legenda curta e natural opcional para acompanhar o envio.' }
                    },
                    required: ['material_id']
                }
            });
        }
        if (optoutCfg.enabled !== false && !refusalDetectedNow) {
            campaignExtraTools.push({
                name: 'mark_lead_not_interested',
                description: 'Registra que o cliente não tem interesse ou pediu para sair da lista. Cancela imediatamente futuras cadências, adiciona na Lista de Cancelados e envia o link/material de despedida se configurado.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        reason: { type: Type.STRING, description: 'Motivo curto (ex: not_interested, stop_requested).' }
                    },
                    required: ['reason']
                }
            });
        }

        // Libera as tools respeitando nível do agente + toggles reais de tools_config no Sênior + campaignExtraTools
        let toolsConfig = [];
        if (agent.level === 'senior') {
            const allowDrive = agent.tools_config?.drive_integration !== false;
            const allowCalendar = agent.tools_config?.calendar_integration !== false;
            const allowedSeniorTools = ALL_TOOLS.filter(t => {
                if (t.name === 'search_files' || t.name === 'send_file') return allowDrive;
                if (t.name === 'check_availability' || t.name === 'schedule_meeting') return allowCalendar;
                return true;
            });
            toolsConfig = [{ functionDeclarations: [...allowedSeniorTools, ...campaignExtraTools] }];
        } else if (agent.level === 'pleno') {
            const allowCalendar = agent.tools_config?.calendar_integration !== false;
            const allowedPlenoTools = ALL_TOOLS.filter(t => {
                if (t.name === 'transfer_to_human') return true;
                if (t.name === 'check_availability' || t.name === 'schedule_meeting') return allowCalendar;
                return false;
            });
            toolsConfig = [{ functionDeclarations: [...allowedPlenoTools, ...campaignExtraTools] }];
        } else {
            // Junior
            toolsConfig = [{ functionDeclarations: [...ALL_TOOLS.filter(t => t.name === 'transfer_to_human'), ...campaignExtraTools] }];
        }

        // 🧠 IMPLEMENTAÇÃO SDK ESTÁVEL COM RETRY DUPLO (503 e 429)
        let contents = [...chatHistory, { role: 'user', parts: [{ text: userMessage }] }];

        console.log(`   🧠 [GEMINI] Pensando (Model: ${activeModel})...`);

        // ⚡ BACKOFF EXPONENCIAL SEVERO: 503 = Sobrecarga do servidor, 429 = Rate Limit da API Key
        // - 503: Usa base de 3s (3s → 6s → 12s → 24s → 48s), troca de modelo na 3ª tentativa
        // - 429: Usa base de 15s (15s → 30s → 90s), máx 3 tentativas. É severo porque cada retry 
        //        consome cota. Se esgotar, retorna NULL — nunca joga erro para cima e nunca mata a fila.
        const generateWithRetry = async (currentContents, retryCount = 0) => {
            try {
                let timer;
                try {
                    return await Promise.race([
                        ai.models.generateContent({
                            model: activeModel,
                            contents: currentContents,
                            config: {
                                systemInstruction,
                                tools: toolsConfig,
                                temperature: 0.5
                            }
                        }),
                        new Promise((_, reject) => {
                            timer = setTimeout(() => reject(new Error('ETIMEDOUT: Gemini generateContent timeout (25s)')), 25000);
                        })
                    ]);
                } finally {
                    if (timer) clearTimeout(timer);
                }
            } catch (err) {
                const msg = String(err?.message || '');
                const is503 = msg.includes('503') || err.status === 503;
                const is429 = msg.includes('429') || err.status === 429 || msg.includes('Resource Exhausted') || msg.includes('RESOURCE_EXHAUSTED');
                const isTransientServerOrNet =
                    err.status === 500 || err.status === 502 || err.status === 504 ||
                    /500|502|504|fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(msg);

                // --- TRATAMENTO 503 / 5xx: Sobrecarga do servidor Gemini (mantém tempo total < LOCK_TTL_MS de 90s) ---
                if ((is503 || isTransientServerOrNet) && retryCount < 3) {
                    const waitTime = Math.pow(2, retryCount) * 3000; // 3s -> 6s -> 12s (total 21s)
                    console.warn(`   ⚠️ [GEMINI ${err.status || 'NET'}] Instabilidade transitória. Tentativa ${retryCount + 1}/3 em ${waitTime}ms...`);
                    await delay(waitTime);

                    if (retryCount === 1 && activeModel !== fallbackLiteModel) {
                        console.warn(`   🔄 [GEMINI] Downgrade para ${fallbackLiteModel} por sobrecarga persistente.`);
                        activeModel = fallbackLiteModel;
                    }
                    return generateWithRetry(currentContents, retryCount + 1);
                }

                if (is503 || isTransientServerOrNet) {
                    // Esgotou retries no Gemini — aciona Camada 3 (Fallback Multi-Provedor) ainda dentro da janela do lock
                    const fallback5xx = await callFallbackLLM({
                        systemInstruction,
                        contents: currentContents,
                        temperature: 0.5,
                        maxTokens: 900
                    });
                    if (fallback5xx?.text) {
                        return { text: fallback5xx.text, functionCalls: null, candidates: [] };
                    }
                    return null;
                }

                // --- 🛡️ TRATAMENTO 429: Rate Limit (CRÍTICO - ANTI-QUEDA) ---
                // Backoff calibrado para não estourar LOCK_TTL_MS (90s): 8s -> 16s (total 24s) -> downgrade Lite -> Camada 3
                if (is429 && retryCount < 2) {
                    const waitTime = retryCount === 0 ? 8000 : 16000;
                    console.warn(`[WARN] [GEMINI 429] Rate Limit atingido. Aguardando ${waitTime / 1000}s (Tentativa ${retryCount + 1}/2)...`);
                    Logger.warn?.('sentinel', `Rate Limit 429 atingido`, { tentativa: retryCount + 1, aguardo_ms: waitTime }, company_id);
                    await delay(waitTime);
                    return generateWithRetry(currentContents, retryCount + 1);
                }

                if (is429) {
                    // Tenta fallback para modelo Lite (quota separada) com 1 tentativa rápida
                    if (activeModel !== fallbackLiteModel) {
                        console.warn(`[WARN] [GEMINI 429] Tentando fallback para ${fallbackLiteModel} (quota separada)...`);
                        activeModel = fallbackLiteModel;
                        await delay(3000);
                        return generateWithRetry(currentContents, 2);
                    }
                    // 🛡️ CAMADA 3: ambos os modelos Gemini em 429 → provedor OpenAI-compatible de emergência
                    const fallback429 = await callFallbackLLM({
                        systemInstruction,
                        contents: currentContents,
                        temperature: 0.5,
                        maxTokens: 900
                    });
                    if (fallback429?.text) {
                        return { text: fallback429.text, functionCalls: null, candidates: [] };
                    }

                    console.error(`[ERROR] [GEMINI 429] Rate Limit persistente em todos os modelos e sem fallback disponível.`);
                    Logger.error?.('sentinel', `Rate Limit 429 Fatal (todos modelos)`, { aviso: 'Resposta adiada para Recovery Watchdog.' }, company_id);
                    return null;
                }

                throw err;
            }
        };

        let result = await generateWithRetry(contents);

        // 🛡️ Guarda de segurança: Se generateWithRetry retornou null (ex: 429 esgotado), aborta silenciosamente.
        if (!result) {
            console.warn(`   ⚠️ [SENTINEL] Resultado nulo (Rate Limit esgotado). Marcando ai_error para rastreabilidade.`);
            // 🛡️ [RASTREABILIDADE] Persiste o erro no banco para o Recovery Watchdog (Missão D) detectar
            // e re-enfileirar a mensagem após o rate limit se recuperar.
            supabase.from('messages')
                .update({ ai_processed: false, ai_error: 'RATE_LIMIT_429' })
                .eq('whatsapp_id', id)
                .eq('company_id', company_id)
                .then()
                .catch(() => {});
            return;
        }


        let response = result;
        let functionCalls = response.functionCalls;
        let loopLimit = 0;

        // Loop de tratamento de Tools
        while (functionCalls && functionCalls.length > 0 && loopLimit < 3) {
            loopLimit++;
            const toolResults = [];

            // Adiciona a resposta do modelo (que contém as chamadas de função) ao histórico
            const modelContent = response?.candidates?.[0]?.content;
            if (!modelContent) break;
            contents.push(modelContent);

            for (const call of functionCalls) {
                const args = (call && typeof call.args === 'object' && call.args !== null) ? call.args : {};
                console.log(`   🛠️ Executando Tool: ${call.name} com args:`, args);
                let output = {};

                try {
                    if (call.name === 'check_availability') {
                        const safeDateArgs = args.dateISO || args.date || args.date_iso;
                        const agentTz = agent.flow_config?.timezone || 'America/Sao_Paulo';
                        output = await checkAvailability(company_id, safeDateArgs, agentTz);
                    }
                    else if (call.name === 'schedule_meeting') {
                        // Lazy lookup de lead.id e owner_id apenas quando a tool de agendamento é invocada
                        if (!lead.id || !lead.owner_id) {
                            const { data: leadRow } = await supabase
                                .from('leads')
                                .select('id, owner_id')
                                .eq('company_id', company_id)
                                .eq('phone', phone)
                                .maybeSingle();
                            if (leadRow) {
                                lead.id = lead.id || leadRow.id;
                                lead.owner_id = lead.owner_id || leadRow.owner_id;
                            }
                            if (!lead.owner_id) {
                                const { data: adminProfile } = await supabase
                                    .from('profiles')
                                    .select('id')
                                    .eq('company_id', company_id)
                                    .in('role', ['owner', 'admin'])
                                    .limit(1)
                                    .maybeSingle();
                                lead.owner_id = adminProfile?.id || null;
                            }
                        }

                        let finalIso = args.dateISO;

                        // Polyfill dinâmico caso a IA cometa o erro de desmembrar date e time
                        if (!finalIso && args.date) {
                            const t = args.time || "00:00:00";
                            if (String(args.date).includes('T')) {
                                finalIso = args.date;
                            } else {
                                finalIso = `${args.date}T${t}`;
                                if (!finalIso.includes('-03:00') && !finalIso.includes('Z')) finalIso += '-03:00';
                            }
                        }

                        output = await scheduleMeeting(company_id, lead.id, args.title, finalIso, args.description, lead.owner_id);
                        if (output && !output.error) {
                            sessionShouldClose = true; // Encerra sessão de primeiro atendimento após agendamento concluído
                        }
                    }
                    else if (call.name === 'transfer_to_human') {
                        await aiStateStore.pauseAI(company_id, contactKey, 'ai_handoff');
                        await aiStateStore.clearActiveAgentSession?.(company_id, contactKey).catch?.(() => {});
                        const reportingPhones = agent.tools_config?.reporting_phones || [];
                        await handoffAndReport(company_id, lead.id, remote_jid, args.summary, args.reason, reportingPhones, msgSessionId);
                        const processedIdsHandoff = Array.isArray(messageData.batchedIds) && messageData.batchedIds.length > 0
                            ? Array.from(new Set([...messageData.batchedIds, id].filter(Boolean)))
                            : [id];
                        await supabase.from('messages')
                            .update({ ai_processed: true, ai_error: null })
                            .in('whatsapp_id', processedIdsHandoff)
                            .eq('company_id', company_id);
                        console.log("   🛑 Chat transferido para humano (IA pausada no Redis e mensagens marcadas).");
                        return; // Encerra a IA imediatamente, humano assumiu
                    }
                    else if (call.name === 'search_files') {
                        output = await searchFiles(company_id, args.query, agent.tools_config?.drive_folder_id || null);
                    }
                    else if (call.name === 'send_file') {
                        output = await sendFile(company_id, remote_jid, args.google_id, msgSessionId, agent.tools_config?.drive_folder_id || null);
                    }
                    else if (call.name === 'send_campaign_material') {
                        const mat = campaignMaterials.find(m => m.id === args.material_id);
                        const activeSess = msgSessionId || await getSessionId(company_id);
                        if (!mat) {
                            output = { error: `Material "${args.material_id}" não encontrado nesta campanha.` };
                        } else if (!activeSess) {
                            output = { error: 'Sessão WhatsApp indisponível no momento.' };
                        } else {
                            output = await campaignOptoutService.sendCampaignMaterialItem({
                                sessionId: activeSess,
                                companyId: company_id,
                                to: remote_jid,
                                material: mat,
                                customCaption: args.custom_caption || '',
                                origin: 'ai'
                            });
                        }
                    }
                    else if (call.name === 'mark_lead_not_interested') {
                        const activeSess = msgSessionId || await getSessionId(company_id);
                        output = await campaignOptoutService.markLeadOptedOut({
                            companyId: company_id,
                            campaignId: campaignRuntime?.kind === 'campaign' ? campaignRuntime.id : null,
                            flowId: campaignRuntime?.kind === 'flow' ? campaignRuntime.id : null,
                            leadId: lead.id,
                            phone,
                            leadName: lead.name,
                            reason: args.reason || 'not_interested',
                            lastMessage: userMessage,
                            optoutConfig: optoutCfg,
                            sessionId: activeSess,
                            remoteJid: remote_jid
                        });
                        sessionShouldClose = true;
                    }
                } catch (toolError) {
                    console.error("   ❌ Erro na Tool:", toolError.message);
                    output = { error: toolError.message };
                }

                toolResults.push({
                    functionResponse: {
                        name: call.name,
                        response: output
                    }
                });
            }

            // Adiciona os resultados das funções ao histórico
            contents.push({ role: 'user', parts: toolResults });

            result = await generateWithRetry(contents);
            if (!result) {
                response = null;
                break;
            }
            response = result;
            functionCalls = response.functionCalls;
        }

        let finalReply = response?.text;

        // Tag opcional de encerramento explícito pela IA + detecção de despedida curta do cliente
        if (finalReply && /\[END_SESSION\]/i.test(finalReply)) {
            sessionShouldClose = true;
            finalReply = finalReply.replace(/\[END_SESSION\]/gi, '').trim();
        }
        if (FAREWELL_REGEX.test(String(userMessage || '').trim())) {
            sessionShouldClose = true;
        }

        // 🛑 [DESCARTE / STOP DE CAMPANHA] Quando o lead recusa definitivamente e não avança
        let shouldDiscardLead = false;
        if (finalReply && /\[(DISCARD_LEAD|STOP_CADENCE)\]/i.test(finalReply)) {
            shouldDiscardLead = true;
            sessionShouldClose = true;
            finalReply = finalReply.replace(/\[(DISCARD_LEAD|STOP_CADENCE)\]/gi, '').trim();
        }

        // Sanitização defensiva: remove eventual tag residual [BOT_STEP: ...] para a IA sempre enviar fala 100% autêntica
        if (finalReply && /\[BOT_STEP:\s*[A-Z0-9_]+\]/i.test(finalReply)) {
            finalReply = finalReply.replace(/\[BOT_STEP:\s*[A-Z0-9_]+\]/gi, '').trim();
        }

        // Marca cadência ativa deste lead como 'replied' (IA assumiu o atendimento) ou 'discarded' (recusa)
        const phoneVariants = (() => {
            const d = String(phone || '').replace(/\D/g, '');
            const set = new Set([d]);
            if (d.startsWith('55') && d.length === 12) set.add(d.slice(0, 4) + '9' + d.slice(4));
            if (d.startsWith('55') && d.length === 13 && d[4] === '9') set.add(d.slice(0, 4) + d.slice(5));
            return Array.from(set).filter(Boolean);
        })();

        if (phoneVariants.length > 0) {
            if (shouldDiscardLead) {
                const activeOptoutConfig = campaignRuntime?.optout_config || null;
                const isLocalDiscard = Boolean(activeOptoutConfig?.allow_other_campaigns) && Boolean(campaignRuntime?.id);
                console.log(`   🚫 [DESCARTE IA] Encerrando ${isLocalDiscard ? 'apenas campanha/fluxo atual' : 'cadências/campanhas ativas'} e registrando Opt-Out para ${phone}.`);
                if (!refusalDetectedNow) {
                    campaignOptoutService.markLeadOptedOut({
                        companyId: company_id,
                        campaignId: campaignRuntime?.kind === 'campaign' ? campaignRuntime.id : null,
                        flowId: campaignRuntime?.kind === 'flow' ? campaignRuntime.id : null,
                        leadId: lead?.id || null,
                        phone,
                        leadName: lead?.name || pushName || null,
                        reason: 'ai_discard_tag',
                        lastMessage: userMessage,
                        optoutConfig: activeOptoutConfig
                    }).catch(() => {});
                }
                let cadenceCancelQ = supabase.from('campaign_cadence_enrollments')
                    .update({
                        status: 'discarded',
                        discard_reason: 'Recusa definitiva identificada pela IA',
                        updated_at: new Date().toISOString()
                    })
                    .eq('company_id', company_id)
                    .in('phone', phoneVariants)
                    .in('status', ['active', 'replied', 'paused']);
                if (isLocalDiscard && campaignRuntime?.kind === 'campaign') {
                    cadenceCancelQ = cadenceCancelQ.eq('campaign_id', campaignRuntime.id);
                }
                cadenceCancelQ.then(() => {}).catch(() => {});

                // Encerra também eventuais Fluxos Visuais ativos para este lead (respeitando escopo local se allow_other_campaigns)
                if (lead?.id && (!isLocalDiscard || campaignRuntime?.kind === 'flow')) {
                    let flowStopQ = supabase.from('campaign_flow_runs')
                        .update({
                            status: 'stopped',
                            updated_at: new Date().toISOString()
                        })
                        .eq('company_id', company_id)
                        .eq('lead_id', lead.id)
                        .in('status', ['running', 'waiting_delay', 'waiting_reply']);
                    if (isLocalDiscard && campaignRuntime?.kind === 'flow') {
                        flowStopQ = flowStopQ.eq('flow_id', campaignRuntime.id);
                    }
                    flowStopQ.then(() => {}).catch(() => {});
                }

                // Marca tag DESCARTADO_IA no lead para evitar re-envio em recorrências futuras
                supabase.from('leads')
                    .select('id, tags')
                    .eq('company_id', company_id)
                    .in('phone', phoneVariants)
                    .limit(1)
                    .maybeSingle()
                    .then(({ data: ldRow }) => {
                        if (!ldRow) return;
                        const currTags = Array.isArray(ldRow.tags) ? ldRow.tags : [];
                        if (!currTags.includes('DESCARTADO_IA')) {
                            supabase.from('leads')
                                .update({ tags: [...currTags, 'DESCARTADO_IA'] })
                                .eq('id', ldRow.id)
                                .then(() => {})
                                .catch(() => {});
                        }
                    })
                    .catch(() => {});
            } else {
                // Lead respondeu → pausa/finaliza a cadência fria para a IA assumir 100%
                supabase.from('campaign_cadence_enrollments')
                    .update({
                        status: 'replied',
                        replied_at: new Date().toISOString(),
                        updated_at: new Date().toISOString()
                    })
                    .eq('company_id', company_id)
                    .in('phone', phoneVariants)
                    .eq('status', 'active')
                    .then(() => {})
                    .catch(() => {});
            }
        }

        // 🤖 [ANTI-BOT / ANTI-IA GUARD — CAMADA 3] Se o próprio Gemini identificou outra IA, gafe de IA ou robô
        if (finalReply && /\[NO_REPLY\]/i.test(finalReply)) {
            console.log(`   🤖 [ANTI-IA GUARD] IA decidiu [NO_REPLY] (outra IA/gafe/robô detectado) para ${contactKey}. Ativando quarentena 30min aguardando humano real.`);
            await setBotQuarantine(company_id, contactKey, 'llm_no_reply_ai_detected');
            supabase.from('messages')
                .update({ ai_processed: true, ai_error: 'NO_REPLY_DECISION' })
                .eq('whatsapp_id', id)
                .eq('company_id', company_id)
                .then()
                .catch(() => {});
            return;
        }

        // =========================================================================
        // 🧠 FLUXO DE COMPORTAMENTO HUMANO AVANÇADO (VISUALIZAR, PENSAR, DIGITAR E QUEBRAR)
        // =========================================================================
        if (finalReply) {
            console.log(`   💬 Resposta final gerada. Iniciando comportamento humano...`);

            // 🕒 CONFIGURAÇÃO DE TIMING (ANTI-BAN)
            const timing = agent.flow_config?.timing || { min_delay_seconds: 10, max_delay_seconds: 30 };
            const minDelay = (timing.min_delay_seconds || 10) * 1000;
            const maxDelay = (timing.max_delay_seconds || 30) * 1000;

            // 🔥 CORREÇÃO: Usa o sessionId da mensagem original se disponível, senão busca o padrão
            const sessionId = msgSessionId || await getSessionId(company_id);

            if (sessionId) {
                // 🛡️ Re-checa pausa humana e anti-duplicidade antes de interagir
                // (humano ou outra resposta da IA pode ter sido enviada enquanto o Gemini pensava)
                const preSendPause = await aiStateStore.isAIPaused(company_id, contactKey);
                if (preSendPause.paused) {
                    console.log(`   ⏸️ [SENTINEL] Humano assumiu durante geração (${preSendPause.reason}). Abortando envio.`);
                    return;
                }

                // Se já existe uma resposta nossa enviada DEPOIS desta mensagem do cliente, aborta para nunca duplicar
                // (Em modo is_reanalyze, o operador pediu explicitamente para retomar a conversa pendente)
                if (!messageData.is_reanalyze && msgTime && !Number.isNaN(msgTime)) {
                    const jidVariantsReply = campaignOptoutService.normalizePhoneVariants(phone).map(v => `${v}@s.whatsapp.net`);
                    if (!jidVariantsReply.includes(remote_jid)) jidVariantsReply.push(remote_jid);
                    const { data: newerReply } = await supabase
                        .from('messages')
                        .select('id')
                        .eq('company_id', company_id)
                        .in('remote_jid', jidVariantsReply)
                        .eq('from_me', true)
                        .gt('created_at', new Date(msgTime).toISOString())
                        .limit(1)
                        .maybeSingle();

                    if (newerReply) {
                        console.log(`   🛡️ [SENTINEL] Resposta posterior já enviada para ${remote_jid}. Abortando envio duplicado.`);
                        return;
                    }
                }

                // PASSO 1: Marcar como lida ("Visualizou") via Gateway
                await whatsappGateway.markRead(sessionId, remote_jid, id);
                console.log(`   👀 Visto Azul enviado. Aguardando delay humano configurado...`);

                // 🛡️ [HUMANIZAÇÃO] Extração de Reação (React) — respeita flow_config.enable_reactions
                // Trava dura: NUNCA reage na 1ª mensagem do lead (só após engajamento positivo real).
                let extractedEmoji = null;
                const userTurnsBeforeThis = chatHistory.filter(m => m.role === 'user').length;
                const reactRegex = /\[REACT:\s*(.+?)\]/i;
                const reactMatch = finalReply.match(reactRegex);
                if (reactMatch) {
                    extractedEmoji = reactMatch[1].trim();
                    finalReply = finalReply.replace(reactRegex, '').trim();
                    if (agent.flow_config?.enable_reactions !== false && userTurnsBeforeThis >= 1) {
                        console.log(`   ❤️ Reação detectada: ${extractedEmoji}`);
                        await whatsappGateway.react(sessionId, remote_jid, id, extractedEmoji);
                    } else {
                        console.log(`   🚫 Reação [${extractedEmoji}] suprimida (${userTurnsBeforeThis < 1 ? '1ª mensagem do lead' : 'enable_reactions=false'}).`);
                    }
                }

                // 🛡️ [HUMANIZAÇÃO] Atraso extra para escutar áudio + Microfone Azul
                let listeningDelay = 0;
                if (message_type === 'audio' || message_type === 'ptt') {
                    if (activeTranscription) {
                        listeningDelay = Math.min(Math.max(activeTranscription.length * 60, 2000), 25000);
                        console.log(`   🎧 Áudio recebido. Simulando escuta por ${Math.round(listeningDelay / 1000)}s...`);
                        await delay(listeningDelay);
                    }
                    // Marca o audio como escutado (Microfone Azul)
                    await whatsappGateway.markPlayed(sessionId, remote_jid, id);
                }

                // PASSO 2: Ficar "olhando/pensando" por um tempo natural antes de começar a digitar
                const initialDelay = randomDelay(minDelay * 0.4, minDelay * 0.8);
                await delay(initialDelay);

                // PASSO 3: Quebra Inteligente de Mensagem
                // Respeita [SPLIT] explícito da IA sem colar balões curtos de volta
                const hasExplicitSplit = /\[SPLIT\]/i.test(finalReply);
                let rawChunks = finalReply.split(/\[SPLIT\]/i).map(c => c.trim()).filter(c => c.length > 0);

                let chunks = [];
                if (hasExplicitSplit) {
                    chunks = rawChunks;
                } else {
                    if (rawChunks.length === 1 && finalReply.length > 300) {
                        rawChunks = finalReply.split(/\n\n+/).map(c => c.trim()).filter(c => c.length > 0);
                    }
                    let tempStr = "";
                    for (const c of rawChunks) {
                        if (tempStr.length + c.length < 150) {
                            tempStr += (tempStr.length > 0 ? "\n" : "") + c;
                        } else {
                            if (tempStr) chunks.push(tempStr);
                            tempStr = c;
                        }
                    }
                    if (tempStr) chunks.push(tempStr);
                }

                if (chunks.length === 0) chunks = [finalReply];

                if (chunks.length > 4) {
                    const limitChunks = [chunks[0]];
                    limitChunks.push(chunks.slice(1, -1).join('\n\n'));
                    limitChunks.push(chunks[chunks.length - 1]);
                    chunks = limitChunks.filter(c => c.length > 0);
                }

                // PASSO 4: Loop de Envio Fracionado (com checagem de pausa humana antes de CADA balão)
                const sentChunks = [];
                for (let i = 0; i < chunks.length; i++) {
                    const chunkPause = await aiStateStore.isAIPaused(company_id, contactKey);
                    if (chunkPause.paused) {
                        console.log(`   ⏸️ [SENTINEL] Intervenção humana detectada no balão ${i + 1}/${chunks.length}. Abortando restante.`);
                        break;
                    }

                    const chunk = chunks[i];
                    let typingTime = randomDelay(5000, 8000);
                    if (i > 0) {
                        typingTime = Math.min(Math.max(chunk.length * 35, 2500), 7000);
                    }

                    try {
                        await whatsappGateway.sendText({
                            sessionId,
                            companyId: company_id,
                            to: remote_jid,
                            text: chunk,
                            origin: 'ai',
                            timingConfig: {
                                override_typing_time: typingTime,
                                min_delay_seconds: timing.min_delay_seconds / 4,
                                max_delay_seconds: timing.max_delay_seconds / 4
                            }
                        });
                        sentChunks.push(chunk);
                        console.log(`   ✅ Parte ${i + 1}/${chunks.length} enviada! (Digitou por ${Math.round(typingTime / 1000)}s)`);

                        if (i < chunks.length - 1) {
                            await delay(randomDelay(1500, 3500));
                        }
                    } catch (sendError) {
                        console.error("   ❌ [ERRO AO ENVIAR PARTE]:", sendError.message);
                    }
                }

                // 🧠 [MEMÓRIA RESUMIDA + SESSÃO DE ATENDIMENTO]
                if (sentChunks.length > 0) {
                    const replyJoined = sentChunks.join('\n');
                    await aiStateStore.appendSessionTurn(company_id, contactKey, 'user', userMessage);
                    await aiStateStore.appendSessionTurn(company_id, contactKey, 'model', replyJoined);

                    if (sessionShouldClose) {
                        await aiStateStore.clearActiveAgentSession(company_id, contactKey);
                        console.log(`   🏁 [SESSÃO] Atendimento encerrado para ${contactKey} (agendamento/despedida).`);
                    } else if (SESSION_TRIGGER_TYPES.has(agent.trigger_config?.type)) {
                        await aiStateStore.setActiveAgentSession(company_id, contactKey, {
                            agentId: agent.id,
                            triggerType: agent.trigger_config.type,
                            startedAt: activeSession?.startedAt || Date.now()
                        });
                    }

                    updateLeadMemoryAsync(ai, {
                        companyId: company_id,
                        contactKey,
                        currentName: lead.name,
                        previousSummary: leadMemory.summary,
                        userMessage,
                        assistantReply: replyJoined
                    });
                }

                // ✅ [RASTREABILIDADE PASSIVA] Marca TODAS as mensagens da rajada como processadas (evita duplicidade no Recovery Watchdog)
                const processedIds = Array.isArray(messageData.batchedIds) && messageData.batchedIds.length > 0
                    ? Array.from(new Set([...messageData.batchedIds, id].filter(Boolean)))
                    : [id];

                supabase.from('messages')
                    .update({ ai_processed: true, ai_error: null })
                    .in('whatsapp_id', processedIds)
                    .eq('company_id', company_id)
                    .then(() => {})
                    .catch(() => {});

            } else {
                // Ao invés de logar erro forte, lança para o BullMQ fazer retry
                throw new Error("SESSION_NOT_FOUND");
            }
        } // Fecha if (finalReply)

    } catch (error) {
        console.error("\n   ❌ [ERRO CRÍTICO NA EXECUÇÃO DA IA]:", error);

        if (error.message === "SESSION_NOT_FOUND") {
            console.log(`   ⚠️ [SENTINEL] Sessão offline/não encontrada. Reenfileirando pelo BullMQ para retry futuro...`);
            throw error; // Repassa para o BullMQ fazer o retry automático
        }

        const isAuthError = error.message?.includes('API key') || error.message?.includes('API_KEY_INVALID') || error.status === 401 || error.status === 403;
        if (isAuthError) {
            console.error(`   ❌ [SENTINEL] Erro de autenticação crítico (API Key inválida). Ativando circuit-breaker (10 min) e marcando mensagem com INVALID_API_KEY para empresa ${company_id}.`);
            try {
                // 🛡️ Ativa circuit-breaker no Redis/RAM sem destruir bot_status dos leads no banco
                await Promise.all([
                    aiStateStore.markKeyInvalid(company_id, 600),
                    supabase.from('messages')
                        .update({ ai_processed: true, ai_error: 'INVALID_API_KEY' })
                        .eq('whatsapp_id', id)
                        .eq('company_id', company_id)
                ]);
                Logger.error('sentinel', `Erro Fatal IA: API Key Inválida/Expirada. Circuit-breaker ativado por 10 min.`, { error: error.message }, company_id);
            } catch (dbErr) {
                console.error(`   ❌ [SENTINEL] Falha ao ativar circuit-breaker/atualizar status no erro de API Key:`, dbErr.message);
            }
        } else {
            if (error.message?.includes('404')) {
                Logger.error('sentinel', `Erro Fatal IA: Modelo Inexistente`, { details: "API Key inválida." }, company_id);
            } else if (!error.message?.includes('SAFETY')) {
                Logger.error('sentinel', `Erro Fatal na IA`, { error: error.message }, company_id);
            }
        }
    } finally {
        releaseContactLock(lockKey, lockToken);

        // 🚀 Se chegaram mensagens do mesmo lead durante o turno, processa imediatamente sem erro/vácuo!
        const pendingNext = pendingAfterLock.get(lockKey);
        if (pendingNext) {
            pendingAfterLock.delete(lockKey);
            setImmediate(() => {
                internalProcessAI(pendingNext).catch((e) => {
                    console.error(`[ERROR] [SENTINEL] Falha na continuação pendente de ${lockKey}: ${e?.message || e}`);
                });
            });
        }
    }
};

export const startSentinel = () => {
    console.log(`[INFO] [SENTINEL] Inteligência Artificial pronta (Modo Execução Direta no Baileys + LeadTracker O(1)).`);
};
