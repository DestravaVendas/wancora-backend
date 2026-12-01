
import { Logger } from '../utils/logger.js';

const SENSITIVE_KEYS = new Set(['password', 'token', 'access_token', 'refresh_token', 'apiKey', 'api_key', 'secret', 'authorization']);

const sanitizeBody = (body) => {
    if (!body || typeof body !== 'object') return undefined;
    const safe = {};
    for (const [k, v] of Object.entries(body)) {
        if (SENSITIVE_KEYS.has(k)) {
            safe[k] = '[REDACTED]';
        } else if (typeof v === 'string' && v.length > 500) {
            safe[k] = v.slice(0, 500) + '...[TRUNCATED]';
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
            body: sanitizeBody(req.body),
            query: req.query,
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
