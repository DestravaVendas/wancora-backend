
import axios from 'axios';
import crypto from 'crypto';
import { createClient } from "@supabase/supabase-js";
import http from 'http';
import https from 'https';
import { assertSafeExternalUrlWithDns } from '../../utils/urlGuard.js';

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });

// Cliente Supabase Service Role para logs
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

/**
 * Gera a assinatura HMAC-SHA256 do payload serializado.
 * Formato: sha256=<hex_digest>
 * Compatível com GitHub Webhooks / Stripe signature style.
 * 
 * @param {string} payloadString - JSON.stringify do payload a ser enviado
 * @param {string} secret - Chave secreta compartilhada (WEBHOOK_SIGNING_SECRET)
 * @returns {string} Assinatura no formato "sha256=<hex>"
 */
const generateHmacSignature = (payloadString, secret) => {
    return 'sha256=' + crypto
        .createHmac('sha256', secret)
        .update(payloadString, 'utf8')
        .digest('hex');
};

export const dispatchWebhook = async (url, event, data, instanceId) => {
    if (!url) return;

    const payload = {
        event,
        timestamp: new Date().toISOString(),
        data
    };

    let status = 0;
    let responseBody = '';
    let safeLogUrl = url;
    try {
        const u = new URL(url);
        safeLogUrl = `${u.origin}${u.pathname}`;
    } catch {}

    try {
        // Proteção anti-SSRF com resolução DNS antes de disparar requisição externa
        await assertSafeExternalUrlWithDns(url);

        // Serializa dentro do try (protege contra objetos circulares/BigInt)
        const payloadString = JSON.stringify(payload);

        const headers = {
            'Content-Type': 'application/json',
        };

        const signingSecret = process.env.WEBHOOK_SIGNING_SECRET;
        if (signingSecret) {
            headers['X-Wancora-Signature'] = generateHmacSignature(payloadString, signingSecret);
            headers['X-Wancora-Timestamp'] = payload.timestamp;
        } else {
            console.warn('⚠️ [WEBHOOK] WEBHOOK_SIGNING_SECRET não configurado. Webhook enviado SEM assinatura HMAC.');
        }

        // Retry automático (até 2 tentativas extras) apenas para 5xx ou erro de rede/timeout
        const MAX_ATTEMPTS = 3;
        let lastError = null;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                const res = await axios.post(url, payloadString, {
                    headers,
                    timeout: 4000,
                    maxRedirects: 0,
                    maxContentLength: 1024 * 1024,
                    httpAgent,
                    httpsAgent
                });
                status = res.status;
                const serializedRes = res.data === undefined ? '' : (typeof res.data === 'string' ? res.data : JSON.stringify(res.data));
                responseBody = serializedRes.substring(0, 1000);
                lastError = null;
                break;
            } catch (err) {
                lastError = err;
                const httpStatus = err.response?.status;
                const isRetryable = !httpStatus || httpStatus >= 500 || httpStatus === 429;
                if (!isRetryable || attempt === MAX_ATTEMPTS) {
                    throw err;
                }
                await new Promise(r => setTimeout(r, 500 * attempt));
            }
        }
        if (lastError) throw lastError;

    } catch (error) {
        status = error.response ? error.response.status : 500;
        responseBody = String(error.message || 'Erro desconhecido').substring(0, 1000);
        console.error(`❌ [WEBHOOK] Falha ao enviar para ${safeLogUrl}:`, error.message);
    } finally {
        // Grava log no banco se tivermos o instanceId (Compliance com DATABASE_SCHEMA)
        if (instanceId) {
            try {
                const { error: logErr } = await supabase.from('webhook_logs').insert({
                    instance_id: instanceId,
                    event_type: event,
                    status: status,
                    payload: payload,
                    response_body: responseBody,
                    created_at: new Date()
                });
                if (logErr) console.error("Erro ao salvar log de webhook:", logErr.message);
            } catch (e) {
                console.error("Erro ao salvar log de webhook:", e.message);
            }
        }
    }
};

/**
 * Valida a assinatura HMAC de um webhook recebido.
 * Use esta função no receptor para verificar a autenticidade.
 * 
 * @param {string} rawBody - Body cru da requisição (string, não parseado)
 * @param {string} signatureHeader - Valor do header X-Wancora-Signature
 * @param {string} secret - Chave secreta (WEBHOOK_SIGNING_SECRET)
 * @returns {boolean}
 */
export const verifyWebhookSignature = (rawBody, signatureHeader, secret) => {
    if (!signatureHeader || !secret) return false;
    const expected = generateHmacSignature(rawBody, secret);
    // timingSafeEqual previne timing attacks na comparação de strings
    try {
        return crypto.timingSafeEqual(
            Buffer.from(expected, 'utf8'),
            Buffer.from(signatureHeader, 'utf8')
        );
    } catch {
        return false;
    }
};
