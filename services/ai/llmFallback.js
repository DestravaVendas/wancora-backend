// =============================================================================
// 🛡️ CAMADA 3 — FALLBACK AUTOMÁTICO MULTI-PROVEDOR (OPENAI-COMPATIBLE)
// =============================================================================
// Acionado EXCLUSIVAMENTE quando os modelos Gemini (Camadas 1 e 2) retornam
// 429 (Rate Limit), 503 (UNAVAILABLE) ou falha de rede persistente.
//
// Provedores suportados automaticamente em cascata (basta configurar a ENV no Render):
//   1. Custom OpenAI-Compatible: LLM_FALLBACK_URL + LLM_FALLBACK_API_KEY (+ LLM_FALLBACK_MODEL)
//   2. Groq:       GROQ_API_KEY       (default: llama-3.3-70b-versatile)
//   3. Cerebras:   CEREBRAS_API_KEY   (default: llama-3.3-70b)
//   4. DeepSeek:   DEEPSEEK_API_KEY   (default: deepseek-chat)
//   5. OpenRouter: OPENROUTER_API_KEY (default: meta-llama/llama-3.3-70b-instruct:free)
//
// Zero dependências externas (usa fetch nativo do Node 22 + AbortController 15s).
// Se nenhuma chave estiver configurada, retorna null silenciosamente sem erro.
// =============================================================================

const REQUEST_TIMEOUT_MS = 15_000;

export const getConfiguredFallbackProviders = () => {
    const providers = [];

    if (process.env.LLM_FALLBACK_URL && process.env.LLM_FALLBACK_API_KEY) {
        providers.push({
            name: process.env.LLM_FALLBACK_NAME || 'custom_openai_compat',
            url: process.env.LLM_FALLBACK_URL.trim(),
            apiKey: process.env.LLM_FALLBACK_API_KEY.trim(),
            model: (process.env.LLM_FALLBACK_MODEL || 'llama-3.3-70b-versatile').trim()
        });
    }

    if (process.env.GROQ_API_KEY) {
        providers.push({
            name: 'groq',
            url: 'https://api.groq.com/openai/v1/chat/completions',
            apiKey: process.env.GROQ_API_KEY.trim(),
            model: (process.env.GROQ_FALLBACK_MODEL || 'llama-3.3-70b-versatile').trim()
        });
    }

    if (process.env.CEREBRAS_API_KEY) {
        providers.push({
            name: 'cerebras',
            url: 'https://api.cerebras.ai/v1/chat/completions',
            apiKey: process.env.CEREBRAS_API_KEY.trim(),
            model: (process.env.CEREBRAS_FALLBACK_MODEL || 'llama-3.3-70b').trim()
        });
    }

    if (process.env.DEEPSEEK_API_KEY) {
        providers.push({
            name: 'deepseek',
            url: 'https://api.deepseek.com/chat/completions',
            apiKey: process.env.DEEPSEEK_API_KEY.trim(),
            model: (process.env.DEEPSEEK_FALLBACK_MODEL || 'deepseek-chat').trim()
        });
    }

    if (process.env.OPENROUTER_API_KEY) {
        providers.push({
            name: 'openrouter',
            url: 'https://openrouter.ai/api/v1/chat/completions',
            apiKey: process.env.OPENROUTER_API_KEY.trim(),
            model: (process.env.OPENROUTER_FALLBACK_MODEL || 'meta-llama/llama-3.3-70b-instruct:free').trim(),
            extraHeaders: {
                'HTTP-Referer': process.env.FRONTEND_URL || 'https://wancora.com.br',
                'X-Title': 'Wancora CRM'
            }
        });
    }

    return providers;
};

export const geminiToOpenAIMessages = (systemInstruction, contents = []) => {
    const messages = [];

    if (systemInstruction && String(systemInstruction).trim()) {
        messages.push({
            role: 'system',
            content: String(systemInstruction).trim()
        });
    }

    for (const item of contents || []) {
        if (!item) continue;
        const role = item.role === 'model' ? 'assistant' : 'user';
        const parts = Array.isArray(item.parts) ? item.parts : [];
        const text = parts
            .map(p => {
                if (typeof p?.text === 'string' && p.text.trim()) return p.text;
                if (p?.functionCall?.name) {
                    return `[Ação executada: ${p.functionCall.name}(${JSON.stringify(p.functionCall.args || {})})]`;
                }
                if (p?.functionResponse?.name) {
                    return `[Resultado da ação ${p.functionResponse.name}: ${JSON.stringify(p.functionResponse.response || {})}]`;
                }
                return '';
            })
            .filter(Boolean)
            .join('\n')
            .trim();
        if (text) {
            messages.push({ role, content: text });
        }
    }

    return messages;
};

export const callFallbackLLM = async ({
    systemInstruction = '',
    contents = [],
    prompt = null,
    temperature = 0.5,
    maxTokens = 800
} = {}) => {
    const providers = getConfiguredFallbackProviders();
    if (providers.length === 0) return null;

    const messages = prompt
        ? [{ role: 'user', content: String(prompt) }]
        : geminiToOpenAIMessages(systemInstruction, contents);

    if (messages.length === 0) return null;

    for (const provider of providers) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

        try {
            const response = await fetch(provider.url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${provider.apiKey}`,
                    ...(provider.extraHeaders || {})
                },
                body: JSON.stringify({
                    model: provider.model,
                    messages,
                    temperature,
                    max_tokens: maxTokens
                }),
                signal: controller.signal
            });

            if (!response.ok) {
                try { await response.body?.cancel?.(); } catch {}
                console.warn(`[WARN] [LLM FALLBACK] Provedor ${provider.name} retornou HTTP ${response.status}. Tentando próximo...`);
                continue;
            }

            const data = await response.json();
            const text = data?.choices?.[0]?.message?.content;
            if (typeof text === 'string' && text.trim().length > 0) {
                console.log(`[INFO] [LLM FALLBACK] Resposta gerada com sucesso via ${provider.name} (${provider.model}).`);
                return {
                    text: text.trim(),
                    provider: provider.name,
                    model: provider.model
                };
            }
        } catch (err) {
            const msg = err?.name === 'AbortError' ? `timeout (${REQUEST_TIMEOUT_MS}ms)` : (err?.message || String(err));
            console.warn(`[WARN] [LLM FALLBACK] Falha em ${provider.name}: ${msg}. Tentando próximo...`);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    return null;
};
