
import { Logger } from '../utils/logger.js';

const SENSITIVE_KEYS = new Set([
    'password', 'token', 'access_token', 'refresh_token',
    'apikey', 'api_key', 'gemini_api_key', 'secret',
    'x-internal-secret', 'authorization', 'cookie', 'set-cookie', 'private_key'
]);

const sanitizeObject = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 4) return undefined;
    if (Array.isArray(obj)) return obj.slice(0, 20).map(item => (typeof item === 'object' ? sanitizeObject(item, depth + 1) : item));
    const safe = {};
    for (const [k, v] of Object.entries(obj)) {
        if (SENSITIVE_KEYS.has(k.toLowerCase())) {
            safe[k] = '[REDACTED]';
        } else if (typeof v === 'string' && v.length > 500) {
            safe[k] = v.slice(0, 500) + '...[TRUNCATED]';
        } else if (v && typeof v === 'object') {
            safe[k] = sanitizeObject(v, depth + 1);
        } else {
            safe[k] = v;
        }
    }
    return safe;
};

export const errorHandler = (err, req, res, next) => {
    const statusCode = err.statusCode || 500;
    const isError = statusCode >= 500;

    // Loga o erro com contexto sanitizado da requisição
    Logger.log(
        isError ? 'error' : 'warn',
        'backend',
        err.message || 'Erro Desconhecido',
        {
            stack: err.stack,
            path: req.path,
            method: req.method,
            body: sanitizeObject(req.body),
            query: sanitizeObject(req.query),
            ip: req.ip,
            user_id: req.user?.id
        },
        req.user?.companyId || req.body?.companyId
    );

    // Resposta segura para o cliente (esconde stack trace em produção)
    res.status(statusCode).json({
        error: statusCode === 500 ? 'Erro interno do servidor.' : err.message,
        details: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
};
