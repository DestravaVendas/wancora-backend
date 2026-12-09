
import { z } from 'zod';

export const validate = (schema) => (req, res, next) => {
    try {
        // Valida req.body (fallback para query/params em GET) e preserva defaults/transforms do Zod
        const source = (req.method === 'GET' || req.method === 'DELETE')
            ? { ...req.query, ...req.params, ...(req.body || {}) }
            : (req.body || {});
        const parsed = schema.parse(source);
        if (req.method !== 'GET' && req.method !== 'DELETE' && parsed && typeof parsed === 'object') {
            req.body = parsed;
        }
        next();
    } catch (error) {
        if (error instanceof z.ZodError) {
            // Formata o erro do Zod para ser legível no Frontend
            const errors = error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join(', ');
            return res.status(400).json({ error: "Dados inválidos", details: errors });
        }
        next(error);
    }
};
