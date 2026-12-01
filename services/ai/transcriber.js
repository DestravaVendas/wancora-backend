import { GoogleGenAI } from "@google/genai";
import { aiStateStore } from "./aiStateStore.js";

const aiClientCache = new Map();

const getAIClient = async (companyId) => {
    let apiKey = (process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();

    if (companyId) {
        const cfg = await aiStateStore.getCompanyAIConfig(companyId);
        if (cfg?.aiConfig?.apiKey && String(cfg.aiConfig.apiKey).trim().length > 10) {
            apiKey = String(cfg.aiConfig.apiKey).trim();
        }
    }

    if (!apiKey) return null;
    if (!aiClientCache.has(apiKey)) {
        aiClientCache.set(apiKey, new GoogleGenAI({ apiKey }));
    }
    return aiClientCache.get(apiKey);
};

/**
 * Transcreve um buffer de áudio usando Gemini 2.5 Flash com retry para 503/429
 */
export const transcribeAudio = async (audioBuffer, mimeType, companyId) => {
    const ai = await getAIClient(companyId);
    if (!ai) {
        console.error("❌ [TRANSCRIBER] Chave API não encontrada.");
        return null;
    }

    const base64Audio = audioBuffer.toString("base64");
    const safeMime = mimeType || 'audio/ogg';
    const maxAttempts = 2;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            const response = await ai.models.generateContent({
                model: attempt === 0 ? "gemini-3.5-transcribe" : "gemini-3.5-flash-lite",
                contents: [
                    { text: "Transcreva este áudio exatamente como foi dito. Se for apenas ruído ou silêncio, retorne [Inaudível]. Apenas o texto, sem formatação." },
                    {
                        inlineData: {
                            mimeType: safeMime,
                            data: base64Audio
                        }
                    }
                ],
                config: { temperature: 0.2 }
            });
            return response.text?.trim() || null;
        } catch (error) {
            const msg = error?.message || '';
            const isTransient = msg.includes('503') || msg.includes('429') || error?.status === 503 || error?.status === 429;
            if (isTransient && attempt < maxAttempts - 1) {
                await new Promise(r => setTimeout(r, 2500));
                continue;
            }
            console.error("❌ [TRANSCRIBER] Falha na transcrição:", msg);
            return null;
        }
    }
    return null;
};
