import { aiStateStore } from './aiStateStore.js';

const SUMMARY_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';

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
            const res = await aiClient.models.generateContent({
                model: SUMMARY_MODEL,
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                config: { temperature: 0.2, maxOutputTokens: 200 }
            });
            rawText = res?.text;
        } catch {
            try {
                const res = await aiClient.models.generateContent({
                    model: FALLBACK_MODEL,
                    contents: [{ role: 'user', parts: [{ text: prompt }] }],
                    config: { temperature: 0.2, maxOutputTokens: 200 }
                });
                rawText = res?.text;
            } catch (fallbackErr) {
                console.warn(`⚠️ [MEMORY] Falha ao resumir memória de ${contactKey}:`, fallbackErr.message);
                return;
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
