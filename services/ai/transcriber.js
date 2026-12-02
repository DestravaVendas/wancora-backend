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
 * Transcreve um buffer de áudio usando gemini-3.5-transcribe com fallback para gemini-3.5-flash-lite
 */
export const transcribeAudio = async (audioBuffer, mimeType, companyId) => {
    const ai = await getAIClient(companyId);
    if (!ai) {
        console.error("❌ [TRANSCRIBER] Chave API não encontrada.");
        return null;
    }

    const base64Audio = audioBuffer.toString("base64");
    const safeMime = mimeType || 'audio/ogg';
    const models = ["gemini-3.5-transcribe", "gemini-3.5-flash-lite"];

    for (let attempt = 0; attempt < models.length; attempt++) {
        try {
            const response = await ai.models.generateContent({
                model: models[attempt],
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
            const parts = response?.candidates?.[0]?.content?.parts || [];
            const extracted = parts
                .map(p => (typeof p?.text === 'string' ? p.text : (typeof p?.audioTranscription?.text === 'string' ? p.audioTranscription.text : '')))
                .filter(Boolean)
                .join(' ')
                .trim();
            return extracted || null;
        } catch (error) {
            const msg = error?.message || '';
            const isTransient = msg.includes('503') || msg.includes('429') || error?.status === 503 || error?.status === 429;
            if (attempt < models.length - 1) {
                console.warn(`⚠️ [TRANSCRIBER] Falha em ${models[attempt]} (${msg}). Tentando fallback ${models[attempt + 1]}...`);
                if (isTransient) await new Promise(r => setTimeout(r, 2000));
                continue;
            }
            console.error("❌ [TRANSCRIBER] Falha na transcrição:", msg);
            return null;
        }
    }
    return null;
};
