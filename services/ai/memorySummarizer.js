import { aiStateStore } from './aiStateStore.js';
import { callFallbackLLM } from './llmFallback.js';

const SUMMARY_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const SUMMARY_TIMEOUT_MS = 20000;
let lastMemoryWarnLog = 0;

const withTimeout = (promise, ms) => {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timeout Gemini Memory (${ms}ms)`)), ms);
            if (typeof timer.unref === 'function') timer.unref();
        })
    ]).finally(() => clearTimeout(timer));
};

/**
 * Atualiza de forma assíncrona (fire-and-forget) o resumo ultracurto do lead
 * no Redis + tabela dedicada `ai_lead_memories`.
 * Nunca bloqueia a resposta ao cliente e nunca lê a tabela `messages`.
 */
export const updateLeadMemoryAsync = (aiClient, {
    companyId,
    contactKey,
    currentName = '',
    previousSummary = '',
    userMessage = '',
    assistantReply = ''
}) => {
    if (!aiClient || !companyId || !contactKey) return;

    Promise.resolve().then(async () => {
        const prompt = [
            'Atualize a ficha de memória CURTA deste lead em JSON estrito.',
            'Regras:',
            '- Retorne APENAS JSON válido: {"leadName":"...","summary":"..."}',
            '- "leadName": nome real do cliente se mencionado ou já conhecido (ou vazio se desconhecido).',
            '- "summary": máximo de 350 caracteres, em tópicos curtos separados por ";", contendo SOMENTE fatos importantes (interesse/produto, dor/necessidade, orçamento/prazo, objeções, próximo passo/agendamento). Sem saudações ou conversa fiada.',
            '',
            `Nome atual: ${currentName || '(desconhecido)'}`,
            `Resumo anterior: ${previousSummary || '(primeiro contato)'}`,
            `Cliente disse: ${String(userMessage).slice(0, 600)}`,
            `IA respondeu: ${String(assistantReply).slice(0, 600)}`
        ].join('\n');

        let rawText = null;
        try {
            const res = await withTimeout(aiClient.models.generateContent({
                model: SUMMARY_MODEL,
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                config: { temperature: 0.2, maxOutputTokens: 200 }
            }), SUMMARY_TIMEOUT_MS);
            rawText = res?.text;
        } catch {
            try {
                const res = await withTimeout(aiClient.models.generateContent({
                    model: FALLBACK_MODEL,
                    contents: [{ role: 'user', parts: [{ text: prompt }] }],
                    config: { temperature: 0.2, maxOutputTokens: 200 }
                }), SUMMARY_TIMEOUT_MS);
                rawText = res?.text;
            } catch (fallbackErr) {
                // 🛡️ CAMADA 3: Tenta provedor OpenAI-compatible antes de adiar o resumo
                const l3 = await callFallbackLLM({ prompt, temperature: 0.2, maxTokens: 200 });
                if (l3?.text) {
                    rawText = l3.text;
                } else {
                    const now = Date.now();
                    const errMsg = fallbackErr?.message || String(fallbackErr);
                    const isTransient = errMsg.includes('503') || errMsg.includes('UNAVAILABLE') || errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED');
                    if (!isTransient || now - lastMemoryWarnLog > 60000) {
                        lastMemoryWarnLog = now;
                        console.warn(`[WARN] [MEMORY] Resumo de memória adiado para ${contactKey} (${isTransient ? 'Gemini 503/429 transitório' : errMsg.slice(0, 140)}).`);
                    }
                    return;
                }
            }
        }

        if (!rawText) return;

        let parsedName = currentName;
        let parsedSummary = previousSummary;

        try {
            const cleaned = rawText.replace(/```json|```/gi, '').trim();
            const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                const obj = JSON.parse(jsonMatch[0]);
                if (obj.leadName && String(obj.leadName).trim()) {
                    parsedName = String(obj.leadName).trim();
                }
                if (obj.summary && String(obj.summary).trim()) {
                    parsedSummary = String(obj.summary).trim();
                }
            }
        } catch {
            // Se não vier JSON limpo, usa o texto truncado como resumo
            parsedSummary = rawText.replace(/```[\s\S]*?```/g, '').trim().slice(0, 350) || previousSummary;
        }

        await aiStateStore.saveLeadMemory(companyId, contactKey, {
            leadName: parsedName,
            summary: parsedSummary
        });
    }).catch(() => {});
};
