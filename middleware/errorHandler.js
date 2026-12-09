
import { Logger } from '../utils/logger.js';

const SENSITIVE_KEY_RX = /(pass(word)?|token|secret|api[-_]?key|authorization|cookie|private[-_]?key|credential|jwt|bearer)/i;

const redactString = (str) => {
    const masked = String(str)
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
        .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GEMINI_KEY]');
    return masked.length > 500 ? masked.slice(0, 500) + '...[TRUNCATED]' : masked;
};

const sanitizeObject = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 4) return undefined;
    if (Array.isArray(obj)) return obj.slice(0, 20).map(item => (typeof item === 'object' ? sanitizeObject(item, depth + 1) : (typeof item === 'string' ? redactString(item) : item)));
    const safe = {};
    for (const [k, v] of Object.entries(obj)) {
        if (SENSITIVE_KEY_RX.test(k)) {
            safe[k] = '[REDACTED]';
        } else if (typeof v === 'string') {
            safe[k] = redactString(v);
        } else if (v && typeof v === 'object') {
            safe[k] = sanitizeObject(v, depth + 1);
        } else {
            safe[k] = v;
        }
    }
    return safe;
};

export const errorHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err);
    const statusCode = err.statusCode || err.status || 500;
    const isError = statusCode >= 500;

    // Loga o erro com contexto sanitizado da requisição (nunca confia em req.body.companyId pré-auth)
    Logger.log(
        isError ? 'error' : 'warn',
        'backend',
        redactString(err.message || 'Erro Desconhecido'),
        {
            stack: err.stack ? redactString(err.stack) : undefined,
            path: req.path,
            method: req.method,
            body: sanitizeObject(req.body),
            query: sanitizeObject(req.query),
            ip: req.ip,
            user_id: req.user?.id
        },
        req.user?.companyId || null
    );

    // Resposta segura para o cliente (esconde stack trace em produção)
    res.status(statusCode).json({
        error: statusCode === 500 ? 'Erro interno do servidor.' : err.message,
        details: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
};
