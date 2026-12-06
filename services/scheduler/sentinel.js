import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI, Type } from "@google/genai";
import { whatsappGateway } from "../gateway/whatsappGateway.js";
import { aiStateStore } from "../ai/aiStateStore.js";
import { updateLeadMemoryAsync } from "../ai/memorySummarizer.js";
import { getSessionId } from "../../controllers/whatsappController.js";
import { scheduleMeeting, handoffAndReport, checkAvailability, searchFiles, sendFile } from "../ai/agentTools.js";
import { Logger } from "../../utils/logger.js";
import { buildSystemPrompt } from "../../utils/promptBuilder.js";
import { expandBotStepCommands } from "../ai/scriptSteps.js";
import getRedisClient from "../redisClient.js";
import { EventEmitter } from "events";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// 🛡️ O antigo aiBus foi desativado em favor da Queue BullMQ (Redis)
// Mantido caso outras partes locais necessitem, mas core agora usa aiQueue.js
export const aiBus = new EventEmitter();

const processingLock = new Set();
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
    let { whatsapp_id: id, content, remote_jid, company_id, from_me, message_type, transcription, created_at, session_id: msgSessionId, push_name: pushName } = messageData;

    console.log(`\n🔔 [RAIO-X SENTINEL — PISTA 1 CEGA] Processando:`, id);

    // 🛡️ [TRAVA HUMANA IMEDIATA + CIRCUIT-BREAKER API KEY] Checa Redis ANTES de qualquer processamento
    const [initialPause, keyBroken] = await Promise.all([
        aiStateStore.isAIPaused(company_id, remote_jid),
        aiStateStore.isKeyInvalid(company_id)
    ]);
    if (initialPause.paused) {
        console.log(`   ⏸️ [SENTINEL] IA pausada no Redis (${initialPause.reason}) para ${remote_jid}. Abortando.`);
        return;
    }
    if (keyBroken) {
        console.warn(`   🔑 [SENTINEL] Circuit-breaker ativo (API Key inválida) para empresa ${company_id}. Abortando.`);
        return;
    }

    // 🛡️ [CONCURRENCY LOCK] Impede que a IA processe o mesmo lead ao mesmo tempo
    const originalLockJid = remote_jid;
    if (processingLock.has(originalLockJid)) {
        console.warn(`   ⚠️ [SENTINEL LOCK] O lead ${originalLockJid} já está sendo processado. Lançando erro para re-enfileirar no BullMQ.`);
        throw new Error('CONCURRENCY_LOCK');
    }
    processingLock.add(originalLockJid);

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
        console.log(`   ⚠️ [SENTINEL] Mensagem ${id} sem conteúdo ou transcrição. Ignorando.`);
        return;
    }

    const msgTime = new Date(created_at).getTime();
    const msgAgeSeconds = (Date.now() - msgTime) / 1000;
    // 🛡️ [FIX BUG 1] O guard de 180s bloqueava TODOS os jobs do Recovery Watchdog.
    // Jobs marcados com is_recovery=true podem recuperar conversas recentes de até 4h no vácuo.
    const maxAgeSeconds = messageData.is_recovery ? (4 * 60 * 60) : 180; // 4h para recovery, 3min para realtime
    if (msgAgeSeconds > maxAgeSeconds) {
        if (!messageData.is_recovery) {
            console.log(`   ❌ Bloqueio: Mensagem muito antiga (${Math.round(msgAgeSeconds)}s > ${maxAgeSeconds}s).`);
            return;
        }
    }

    // 🛡️ [LOCK POR CONTATO] Impede processamento paralelo duplicado para o mesmo cliente
    // (ex: quando o lead manda 2 mensagens em sequência durante a digitação da IA)
    const rawDigitsForLock = String(remote_jid || '').split('@')[0].replace(/\D/g, '');
    const canonicalLockPhone = (rawDigitsForLock.startsWith('55') && rawDigitsForLock.length === 13 && rawDigitsForLock[4] === '9')
        ? rawDigitsForLock.slice(0, 4) + rawDigitsForLock.slice(5)
        : rawDigitsForLock;
    const lockKey = `${company_id}:${msgSessionId}:${canonicalLockPhone || remote_jid}`;
    if (processingLock.has(lockKey)) {
        console.log(`   ❌ Bloqueio: Conversa ${canonicalLockPhone || remote_jid} já em processamento simultâneo.`);
        return;
    }
    processingLock.add(lockKey);
    const lockTimer = setTimeout(() => processingLock.delete(lockKey), 120000);

    let searchPhone = remote_jid.split('@')[0].replace(/\D/g, '');
    
    // 🛡️ CORREÇÃO DE LID: Se for LID, busca o telefone real no identity_map
    if (remote_jid.includes('@lid')) {
        try {
            const { data: idMap } = await supabase.from('identity_map')
                .select('phone_jid')
                .eq('company_id', company_id)
                .eq('lid_jid', remote_jid)
                .maybeSingle();
                
            if (idMap && idMap.phone_jid) {
                searchPhone = idMap.phone_jid.split('@')[0].replace(/\D/g, '');
                console.log(`   🗺️ LID Resolvido: ${remote_jid} -> ${searchPhone}`);
                // [FIX] Update remote_jid so we actually send to the real PN!
                remote_jid = idMap.phone_jid;
            }
        } catch (e) {
            console.error("   ❌ Erro ao resolver LID no Sentinel:", e.message);
        }
    }

    const contactKey = aiStateStore.normalizeContactKey(remote_jid);
    const phone = searchPhone;

    // 🧠 [PISTA 1 — ZERO LEITURA DE `messages` OU `leads` DO CHAT]
    // Carrega em paralelo: Memória Resumida do Lead + Config/Agentes + Turnos Imediatos + Passe Whitelist/Campanha + Sessão Ativa
    const [leadMemory, companyAICfg, recentTurns, leadAuth, activeSession] = await Promise.all([
        aiStateStore.getLeadMemory(company_id, contactKey),
        aiStateStore.getCompanyAIConfig(company_id),
        aiStateStore.getRecentTurns(company_id, contactKey),
        aiStateStore.getLeadAuthorization(company_id, contactKey),
        aiStateStore.getActiveAgentSession(company_id, contactKey)
    ]);

    // 🔒 [DEFESA EM PROFUNDIDADE — WHITELIST]
    // Caso o modo restrito tenha sido ativado enquanto a mensagem estava no debounce
    if ((companyAICfg.aiConfig?.listening_mode || 'open') === 'whitelist_only' && !leadAuth?.authorized) {
        console.log(`   🔒 [SENTINEL - WHITELIST] Bloqueio: Contato ${contactKey} sem passe ativo no modo restrito.`);
        return;
    }

    const resolvedLeadName = leadMemory.leadName || pushName || phone || 'Cliente';
    const lead = {
        id: messageData.lead_id || null,
        name: resolvedLeadName,
        owner_id: null,
        pipeline_stage_id: null
    };

    console.log(`   🧠 [MEMÓRIA] Contato: ${resolvedLeadName} (${contactKey}) | Resumo: ${leadMemory.summary ? 'SIM' : 'NOVO'}`);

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

        const sessionIdStop = msgSessionId || await getSessionId(company_id);
        if (sessionIdStop) {
            await whatsappGateway.sendText({
                sessionId: sessionIdStop,
                companyId: company_id,
                to: remote_jid,
                text: 'Entendido! Vou transferir seu atendimento para um de nossos especialistas agora mesmo. Em instantes alguém da equipe vai falar com você.',
                origin: 'ai',
                timingConfig: { min_delay_seconds: 2, max_delay_seconds: 4, override_typing_time: 2000 }
            }).catch(() => {});
        }

        const processedIdsStop = Array.isArray(messageData.batchedIds) && messageData.batchedIds.length > 0
            ? Array.from(new Set([...messageData.batchedIds, id].filter(Boolean)))
            : [id];
        supabase.from('messages')
            .update({ ai_processed: true, ai_error: null })
            .in('whatsapp_id', processedIdsStop)
            .eq('company_id', company_id)
            .then(() => {}).catch(() => {});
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


        // 🤖 [ANTI-BOT / ANTI-IA GUARD — CAMADA 1 & QUARENTENA (0 TOKENS)]
        // Verifica antes de gastar cota do Gemini se a mensagem é saudação automática, URA, loop ou outra IA.
        const isFirstUserTurn = !recentTurns || recentTurns.filter(t => t.role === 'user').length === 0;
        const botCheck = detectAutomatedOrBotMessage(userMessage, isFirstUserTurn, recentTurns);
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

        // 🧠 [MEMÓRIA DE TURNOS IMEDIATOS NO REDIS] — ZERO leitura da tabela `messages`
        let chatHistory = [];
        if (recentTurns && recentTurns.length > 0) {
            const rawHistory = recentTurns.map(t => ({
                role: t.role === 'model' ? 'model' : 'user',
                parts: [{ text: t.text }]
            }));
            const firstUserIndex = rawHistory.findIndex(msg => msg.role === 'user');
            if (firstUserIndex !== -1) {
                chatHistory = rawHistory.slice(firstUserIndex);
            }
        }

        let systemInstruction = buildSystemPrompt(agent);
        const textFilesKnowledge = agent.knowledge_config?.text_files?.map(f => `Documento: ${f.name} - Link: ${f.url}`).join('\n') || '';
        const mediaFilesKnowledge = agent.knowledge_config?.media_files?.map(f => `Mídia (${f.type || 'arquivo'}): ${f.name}${f.caption ? ` (${f.caption})` : ''} - Link: ${f.url}`).join('\n') || '';
        const filesKnowledge = [textFilesKnowledge, mediaFilesKnowledge].filter(Boolean).join('\n');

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
        if (leadAuth?.authorized && leadAuth.source === 'campaign' && leadAuth.offerContext) {
            systemInstruction += `\n[CONTEXTO DA CAMPANHA ENVIADA]\nVocê acabou de abordar este lead através da campanha "${leadAuth.campaignName || 'Campanha'}".\nMensagem exata enviada no disparo: "${leadAuth.offerContext}"\nDê continuidade natural a esta oferta com base na resposta do cliente.`;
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

        // Libera as tools respeitando nível do agente + toggles reais de tools_config no Sênior
        let toolsConfig = [];
        if (agent.level === 'senior') {
            const allowDrive = agent.tools_config?.drive_integration !== false;
            const allowCalendar = agent.tools_config?.calendar_integration !== false;
            const allowedSeniorTools = ALL_TOOLS.filter(t => {
                if (t.name === 'search_files' || t.name === 'send_file') return allowDrive;
                if (t.name === 'check_availability' || t.name === 'schedule_meeting') return allowCalendar;
                return true;
            });
            toolsConfig = [{ functionDeclarations: allowedSeniorTools }];
        } else if (agent.level === 'pleno') {
            const allowCalendar = agent.tools_config?.calendar_integration !== false;
            const allowedPlenoTools = ALL_TOOLS.filter(t => {
                if (t.name === 'transfer_to_human') return true;
                if (t.name === 'check_availability' || t.name === 'schedule_meeting') return allowCalendar;
                return false;
            });
            toolsConfig = [{ functionDeclarations: allowedPlenoTools }];
        } else {
            // Junior
            toolsConfig = [{ functionDeclarations: ALL_TOOLS.filter(t => t.name === 'transfer_to_human') }];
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
                return await ai.models.generateContent({
                    model: activeModel,
                    contents: currentContents,
                    config: {
                        systemInstruction,
                        tools: toolsConfig,
                        temperature: 0.5
                    }
                });
            } catch (err) {
                const is503 = err.message?.includes('503') || err.status === 503;
                const is429 = err.message?.includes('429') || err.status === 429 || err.message?.includes('Resource Exhausted') || err.message?.includes('RESOURCE_EXHAUSTED');

                // --- TRATAMENTO 503: Sobrecarga do servidor Gemini ---
                if (is503 && retryCount < 5) {
                    const waitTime = Math.pow(2, retryCount) * 3000;
                    console.warn(`   ⚠️ [GEMINI 503] Alta Demanda. Tentativa ${retryCount + 1}/5 em ${waitTime}ms...`);
                    await delay(waitTime);

                    // Na 3ª tentativa, downgrade para modelo mais leve
                    if (retryCount === 2) {
                        console.warn(`   🔄 [GEMINI] Downgrade para ${fallbackLiteModel} por sobrecarga persistente.`);
                        activeModel = fallbackLiteModel;
                    }
                    return generateWithRetry(currentContents, retryCount + 1);
                }

                // --- 🛡️ TRATAMENTO 429: Rate Limit (CRÍTICO - ANTI-QUEDA) ---
                // Backoff severo: 15s → 30s → 90s (3 tentativas máximas)
                // NUNCA relança o erro. Se esgotar, retorna null para não matar a fila.
                if (is429 && retryCount < 3) {
                    const waitTime = retryCount === 0 ? 15000 : retryCount === 1 ? 30000 : 90000;
                    console.warn(`   🚫 [GEMINI 429] Rate Limit atingido. Aguardando ${waitTime / 1000}s (Tentativa ${retryCount + 1}/3)...`);
                    Logger.warn?.('sentinel', `Rate Limit 429 atingido`, { tentativa: retryCount + 1, aguardo_ms: waitTime }, company_id);
                    await delay(waitTime);
                    return generateWithRetry(currentContents, retryCount + 1);
                }

                if (is429) {
                    // Esgotou todas as tentativas de 429: tenta fallback para modelo Lite (quota separada).
                    if (activeModel !== fallbackLiteModel) {
                        console.warn(`   🔄 [GEMINI 429] Tentando fallback para ${fallbackLiteModel} (quota separada)...`);
                        activeModel = fallbackLiteModel;
                        await delay(5000); // Pausa curta antes de tentar o modelo alternativo
                        return generateWithRetry(currentContents, 0); // Reinicia contagem de retries com novo modelo
                    }
                    // Se já está no modelo Lite e ainda está em 429, desiste:
                    console.error(`   ❌ [GEMINI 429] Rate Limit persistente em ambos os modelos. Abortando sem derrubar a fila.`);
                    Logger.error?.('sentinel', `Rate Limit 429 Fatal (ambos modelos)`, { aviso: 'Resposta abortada silenciosamente.' }, company_id);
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
            contents.push(response.candidates[0].content);

            for (const call of functionCalls) {
                console.log(`   🛠️ Executando Tool: ${call.name} com args:`, call.args);
                let output = {};

                try {
                    if (call.name === 'check_availability') {
                        const safeDateArgs = call.args.dateISO || call.args.date || call.args.date_iso;
                        output = await checkAvailability(company_id, safeDateArgs);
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

                        let finalIso = call.args.dateISO;

                        // Polyfill dinâmico caso a IA cometa o erro de desmembrar date e time
                        if (!finalIso && call.args.date) {
                            const t = call.args.time || "00:00:00";
                            if (call.args.date.includes('T')) {
                                finalIso = call.args.date;
                            } else {
                                finalIso = `${call.args.date}T${t}`;
                                if (!finalIso.includes('-03:00') && !finalIso.includes('Z')) finalIso += '-03:00';
                            }
                        }

                        output = await scheduleMeeting(company_id, lead.id, call.args.title, finalIso, call.args.description, lead.owner_id);
                        if (output && !output.error) {
                            sessionShouldClose = true; // Encerra sessão de primeiro atendimento após agendamento concluído
                        }
                    }
                    else if (call.name === 'transfer_to_human') {
                        await aiStateStore.pauseAI(company_id, contactKey, 'ai_handoff');
                        const reportingPhones = agent.tools_config?.reporting_phones || [];
                        await handoffAndReport(company_id, lead.id, remote_jid, call.args.summary, call.args.reason, reportingPhones);
                        console.log("   🛑 Chat transferido para humano (IA pausada no Redis).");
                        return; // Encerra a IA imediatamente, humano assumiu
                    }
                    else if (call.name === 'search_files') {
                        output = await searchFiles(company_id, call.args.query, agent.tools_config?.drive_folder_id || null);
                    }
                    else if (call.name === 'send_file') {
                        output = await sendFile(company_id, remote_jid, call.args.google_id);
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

        // 🤖 [MOTOR HÍBRIDO — BOT EXECUTOR] Expande comandos [BOT_STEP: ID] para o texto oficial
        if (finalReply && /\[BOT_STEP:\s*[A-Z0-9_]+\]/i.test(finalReply)) {
            const expanded = expandBotStepCommands(finalReply, agent, {
                leadName: lead?.name || '',
                companyName: lead?.company_name || ''
            });
            if (expanded.expandedSteps.length > 0) {
                console.log(`   🤖 [BOT_STEP] IA comandou etapa(s) [${expanded.expandedSteps.join(', ')}] — texto oficial expandido pelo Bot local.`);
                finalReply = expanded.text;
            }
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
                console.log(`   🚫 [DESCARTE IA] Encerrando cadências/campanhas ativas para ${phone} (recusa definitiva).`);
                supabase.from('campaign_cadence_enrollments')
                    .update({
                        status: 'discarded',
                        discard_reason: 'Recusa definitiva identificada pela IA',
                        updated_at: new Date().toISOString()
                    })
                    .eq('company_id', company_id)
                    .in('phone', phoneVariants)
                    .in('status', ['active', 'replied', 'paused'])
                    .then(() => {})
                    .catch(() => {});

                // Encerra também eventuais Fluxos Visuais ativos para este lead
                if (lead?.id) {
                    supabase.from('campaign_flow_runs')
                        .update({
                            status: 'stopped',
                            updated_at: new Date().toISOString()
                        })
                        .eq('company_id', company_id)
                        .eq('lead_id', lead.id)
                        .in('status', ['running', 'waiting_delay', 'waiting_reply'])
                        .then(() => {})
                        .catch(() => {});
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
                if (msgTime && !Number.isNaN(msgTime)) {
                    const { data: newerReply } = await supabase
                        .from('messages')
                        .select('id')
                        .eq('company_id', company_id)
                        .eq('remote_jid', remote_jid)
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
            console.error(`   ❌ [SENTINEL] Erro de autenticação crítico (API Key inválida). Pausando robôs e marcando mensagem com erro INVALID_API_KEY para empresa ${company_id}.`);
            try {
                await Promise.all([
                    aiStateStore.markKeyInvalid(company_id, 600),
                    supabase.from('messages')
                        .update({ ai_processed: true, ai_error: 'INVALID_API_KEY' })
                        .eq('whatsapp_id', id)
                        .eq('company_id', company_id),
                    supabase.from('leads')
                        .update({ bot_status: 'off' })
                        .eq('company_id', company_id)
                ]);
                Logger.error('sentinel', `Erro Fatal IA: API Key Inválida/Expirada. Robôs pausados.`, { error: error.message }, company_id);
            } catch (dbErr) {
                console.error(`   ❌ [SENTINEL] Falha ao desativar bot/atualizar status no erro de API Key:`, dbErr.message);
            }
        } else {
            if (error.message?.includes('404')) {
                Logger.error('sentinel', `Erro Fatal IA: Modelo Inexistente`, { details: "API Key inválida." }, company_id);
            } else if (!error.message?.includes('SAFETY')) {
                Logger.error('sentinel', `Erro Fatal na IA`, { error: error.message }, company_id);
            }
        }
    } finally {
        clearTimeout(lockTimer);
        processingLock.delete(lockKey);
        processingLock.delete(originalLockJid);
        if (remote_jid !== originalLockJid) {
            processingLock.delete(remote_jid);
        }
    }
};

// 🛡️ O FIM DOS TIMEOUTS E MEMORY LOCKS
export const startSentinel = () => {
    // startSentinel mantido por compatibilidade de boot do server.js
    // Mas agora não escuta o EventBus (isso foi offloadado pra aiQueue.js via BullMQ/import em runtime)
    console.log("🟢 [SENTINEL] Inteligência Artificial pronta e disponível (Modo Async Queue)!");
};
