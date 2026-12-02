
import express from "express";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI, Type } from "@google/genai";
import { 
    createGroup, updateGroup, getGroupMetadata,
    createCommunity, 
    syncCatalog,
    triggerStressTest,
    triggerAITest,
    refreshContactPic
} from "../controllers/whatsappController.js";
import { requireAuth, requireSessionTenant } from "../middleware/auth.js";
import { aiStateStore } from "../services/ai/aiStateStore.js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const router = express.Router();

router.use(requireAuth);

// =============================================================================
// 🧠 CONTROLE EM TEMPO REAL DA PISTA 1 (IA / REDIS) — Não exige sessionId
// =============================================================================
const aiStatusSchema = z.object({
    contactJid: z.string().min(3),
    status: z.enum(['active', 'paused', 'off']),
    durationSeconds: z.number().int().min(60).max(86400 * 30).optional(),
    grantWhitelist: z.boolean().optional()
});

router.post("/ai/status", async (req, res) => {
    try {
        const parsed = aiStatusSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Payload inválido.", details: parsed.error.flatten() });
        }

        const companyId = req.user.companyId;
        const { contactJid, status, durationSeconds, grantWhitelist = true } = parsed.data;

        if (status === 'active') {
            await aiStateStore.resumeAI(companyId, contactJid);
            // No modo restrito (whitelist_only), ativar manualmente o bot concede passe manual para este lead
            if (grantWhitelist) {
                await aiStateStore.authorizeLead(companyId, contactJid, {
                    source: 'manual',
                    ttlSeconds: 86400 * 30
                });
            }
        } else {
            const reason = status === 'off' ? 'manual_off' : 'manual_web';
            // Para 'off' aplicamos TTL longo (30 dias) se não especificado e revogamos passe ativo
            const ttl = durationSeconds || (status === 'off' ? 86400 * 30 : undefined);
            await aiStateStore.pauseAI(companyId, contactJid, reason, ttl);
            if (status === 'off') {
                await aiStateStore.revokeLeadAuthorization(companyId, contactJid);
            }
        }

        return res.json({
            success: true,
            status,
            contactKey: aiStateStore.normalizeContactKey(contactJid)
        });
    } catch (e) {
        return res.status(500).json({ error: "Falha ao sincronizar estado da IA no Redis." });
    }
});

const aiAuthorizeSchema = z.object({
    contactJid: z.string().min(3),
    authorized: z.boolean(),
    agentId: z.string().uuid().nullable().optional(),
    durationDays: z.number().int().min(1).max(90).optional()
});

router.get("/ai/authorize/:contactJid", async (req, res) => {
    try {
        const auth = await aiStateStore.getLeadAuthorization(req.user.companyId, decodeURIComponent(req.params.contactJid));
        return res.json({ success: true, authorization: auth });
    } catch {
        return res.status(500).json({ error: "Falha ao consultar autorização do lead." });
    }
});

router.post("/ai/authorize", async (req, res) => {
    try {
        const parsed = aiAuthorizeSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Payload inválido.", details: parsed.error.flatten() });
        }

        const companyId = req.user.companyId;
        const { contactJid, authorized, agentId = null, durationDays = 30 } = parsed.data;

        if (authorized) {
            const pass = await aiStateStore.authorizeLead(companyId, contactJid, {
                source: 'manual',
                agentId,
                ttlSeconds: durationDays * 86400
            });
            await aiStateStore.resumeAI(companyId, contactJid);
            return res.json({ success: true, authorization: pass });
        } else {
            await aiStateStore.revokeLeadAuthorization(companyId, contactJid);
            return res.json({ success: true, authorization: { authorized: false } });
        }
    } catch {
        return res.status(500).json({ error: "Falha ao atualizar autorização do lead." });
    }
});

const aiModeSchema = z.object({
    listening_mode: z.enum(['open', 'whitelist_only'])
});

router.post("/ai/mode", async (req, res) => {
    try {
        const parsed = aiModeSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: "Modo inválido. Use 'open' ou 'whitelist_only'." });
        }

        const companyId = req.user.companyId;
        const { listening_mode } = parsed.data;

        const { data: company } = await supabase
            .from('companies')
            .select('ai_config')
            .eq('id', companyId)
            .maybeSingle();

        const mergedConfig = {
            ...(company?.ai_config || {}),
            listening_mode
        };

        const { error } = await supabase
            .from('companies')
            .update({ ai_config: mergedConfig })
            .eq('id', companyId);

        if (error) throw error;

        await aiStateStore.invalidateCompanyAIConfig(companyId);

        return res.json({ success: true, listening_mode });
    } catch {
        return res.status(500).json({ error: "Falha ao atualizar modo de escuta da IA." });
    }
});

router.post("/ai/invalidate-cache", async (req, res) => {
    try {
        await aiStateStore.invalidateCompanyAIConfig(req.user.companyId);
        return res.json({ success: true, invalidated: true });
    } catch (e) {
        return res.status(500).json({ error: "Falha ao invalidar cache de configuração da IA." });
    }
});

router.post("/ai/invalidate-ignored", async (req, res) => {
    try {
        const jids = Array.isArray(req.body?.jids) ? req.body.jids.slice(0, 1000) : [];
        await aiStateStore.invalidateContactIgnored(req.user.companyId, jids);
        return res.json({ success: true, count: jids.length });
    } catch {
        return res.status(500).json({ error: "Falha ao invalidar cache de contatos ignorados." });
    }
});

// =============================================================================
// 🔐 PROXY SEGURO GEMINI BYOK (Elimina NEXT_PUBLIC_GEMINI_API_KEY do Browser)
// =============================================================================
const resolveCompanyGemini = async (companyId, preferredDefault = 'gemini-3.6-flash') => {
    const cfg = await aiStateStore.getCompanyAIConfig(companyId);
    const apiKey = (cfg?.aiConfig?.apiKey || process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
    if (!apiKey) throw new Error("API Key do Gemini não configurada para esta empresa.");
    const rawModel = cfg?.aiConfig?.model;
    const isValid = rawModel && !/preview|gemini-1\.5|gemini-2\.0|gemini-2\.5/i.test(rawModel);
    const model = preferredDefault === 'gemini-3.5-flash-lite'
        ? 'gemini-3.5-flash-lite'
        : (isValid ? rawModel : preferredDefault);
    return { ai: new GoogleGenAI({ apiKey }), model };
};

const SIMULATOR_TOOLS = [
    {
        name: "schedule_meeting",
        description: "Agenda uma reunião ou compromisso no calendário.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                title: { type: Type.STRING, description: "Título do evento." },
                dateISO: { type: Type.STRING, description: "Data e hora ISO 8601." }
            },
            required: ["title", "dateISO"]
        }
    },
    {
        name: "search_files",
        description: "Busca arquivos no drive.",
        parameters: {
            type: Type.OBJECT,
            properties: { query: { type: Type.STRING } },
            required: ["query"]
        }
    }
];

const generateWithFallback = async (ai, primaryModel, params) => {
    try {
        return await ai.models.generateContent({ model: primaryModel, ...params });
    } catch (err) {
        const msg = String(err?.message || '');
        const isTransient = err?.status === 503 || err?.status === 429 || /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand/i.test(msg);
        if (isTransient && primaryModel !== 'gemini-3.5-flash-lite') {
            console.warn(`⚠️ [AI PROXY] ${primaryModel} indisponível (${msg.slice(0, 80)}). Fallback para gemini-3.5-flash-lite.`);
            return await ai.models.generateContent({ model: 'gemini-3.5-flash-lite', ...params });
        }
        throw err;
    }
};

router.post("/ai/simulate", async (req, res) => {
    try {
        const { history = [], systemInstruction = '', knowledgeBase = '' } = req.body || {};
        const { ai, model } = await resolveCompanyGemini(req.user.companyId);

        const fullSystemPrompt = `${systemInstruction}\n\n--- CONHECIMENTO SIMULADO (RAG) ---\n${knowledgeBase}`;
        const formattedHistory = Array.isArray(history)
            ? history.map(h => {
                const role = (h.role === 'assistant' || h.role === 'model') ? 'Agente' : 'Cliente';
                const text = h.parts?.[0]?.text || h.text || '';
                return `${role}: ${text}`;
            }).join('\n')
            : '';

        const result = await generateWithFallback(ai, model, {
            contents: formattedHistory || 'Olá',
            config: {
                systemInstruction: fullSystemPrompt,
                tools: [{ functionDeclarations: SIMULATOR_TOOLS }],
                temperature: 0.7
            }
        });

        const functionCalls = result.functionCalls;
        if (functionCalls && functionCalls.length > 0) {
            const call = functionCalls[0];
            return res.json({
                text: `[🤖 AÇÃO DO SISTEMA]\nO agente executou: *${call.name}*\nDados: \`\`\`${JSON.stringify(call.args)}\`\`\``
            });
        }

        return res.json({ text: result.text || '' });
    } catch (e) {
        return res.status(500).json({ error: e.message || "Erro na simulação Gemini." });
    }
});

router.post("/ai/smart-reply", async (req, res) => {
    try {
        const { history = '', tone = 'professional' } = req.body || {};
        const { ai, model } = await resolveCompanyGemini(req.user.companyId, 'gemini-3.5-flash-lite');

        const result = await generateWithFallback(ai, model, {
            contents: String(history).slice(0, 6000),
            config: {
                systemInstruction: `Você é um assistente CRM. Responda em PT-BR. Tom: ${tone}. Conciso.`
            }
        });

        return res.json({ text: result.text || '' });
    } catch (e) {
        return res.status(500).json({ error: e.message || "Falha ao gerar resposta sugerida." });
    }
});

router.post("/ai/prompt-helper", async (req, res) => {
    try {
        const { mode, currentPrompt, inputs } = req.body || {};
        const { ai, model } = await resolveCompanyGemini(req.user.companyId);

        let contents = '';
        if (mode === 'optimize') {
            contents = `Atue como Engenheiro de Prompt Sênior. Melhore e estruture o seguinte prompt para um agente de vendas:\n"${String(currentPrompt || '').slice(0, 6000)}"`;
        } else {
            const i = inputs || {};
            contents = `Crie um System Instruction para um Agente de Vendas. Empresa: ${i.companyName || ''}. Produto: ${i.product || ''}. Público: ${i.audience || ''}. Tom: ${i.tone || ''}. Extra: ${i.extra || ''}. Responda apenas o prompt.`;
        }

        const result = await generateWithFallback(ai, model, { contents });
        return res.json({ text: result.text || '' });
    } catch (e) {
        return res.status(500).json({ error: e.message || "Falha ao gerar/otimizar prompt." });
    }
});

// A partir daqui todas as rotas operam em uma sessão específica do WhatsApp
router.use(requireSessionTenant);

// Grupos
router.post("/group/create", createGroup);
router.post("/group/update", updateGroup); 
router.post("/group/metadata", getGroupMetadata); // NOVO

// Comunidades
router.post("/community/create", createCommunity);

// Catálogo
router.post("/catalog/sync", syncCatalog);

// Testes de Stress e IA (Apenas Donos/Admins)
const requireAdminRole = (req, res, next) => {
    if (!['owner', 'admin'].includes(req.user?.role)) {
        return res.status(403).json({ error: "Acesso negado. Apenas administradores podem executar testes de estresse." });
    }
    next();
};
router.post("/stress/campaign", requireAdminRole, triggerStressTest);
router.post("/stress/ai", requireAdminRole, triggerAITest);

// ⚠️ [STUB] getSyncStatus não implementado no controller — rota reservada para futura implementação
router.get('/instances/:sessionId/sync-status', (req, res) => {
    res.status(501).json({ error: 'sync-status não implementado neste servidor.' });
});

// 🛡️ [NOVO] Rota para Refresh Manual de Foto de Perfil
router.post('/contact/refresh-pic', refreshContactPic);

export default router;
