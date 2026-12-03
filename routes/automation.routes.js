
import express from "express";
import crypto from "crypto";
import { RateLimiterMemory } from 'rate-limiter-flexible';
import {
    createCampaign,
    sendCampaignTest,
    aiRewriteCampaignCopy,
    updateCampaignStatus,
    getCampaignReport,
    deleteCampaign,
    retryCampaign
} from "../controllers/campaignController.js";
import { sendAppointmentConfirmation } from '../controllers/appointmentController.js';
import { requireAuth } from "../middleware/auth.js";

const router = express.Router();

// --- RATE LIMITER: Proteção da rota pública de agendamentos ---
// 10 requisições por IP a cada 15 minutos (900 segundos)
// Usa RateLimiterMemory (sem Redis) — suficiente para proteção básica em instância única
const appointmentLimiter = new RateLimiterMemory({
    points: 10,         // Número de requisições permitidas
    duration: 900,      // Janela de tempo em segundos (15 min)
    blockDuration: 900, // Bloqueia por mais 15 min após esgotar os pontos
});

const appointmentRateLimit = async (req, res, next) => {
    try {
        await appointmentLimiter.consume(req.ip);
        next();
    } catch {
        res.status(429).json({
            error: 'Muitas requisições. Tente novamente em 15 minutos.',
            retryAfter: 900
        });
    }
};

// --- VALIDAÇÃO HÍBRIDA: SECRET INTERNO (Server Action público) OU JWT AUTENTICADO (Dashboard) ---
const requireInternalSecretOrAuth = (req, res, next) => {
    const providedSecret = req.headers['x-internal-secret'];
    const secret = process.env.INTERNAL_API_SECRET;

    if (typeof providedSecret === 'string' && providedSecret.length > 0) {
        if (!secret) {
            console.error('🚨 [SECURITY] INTERNAL_API_SECRET não configurado. Bloqueando rota pública.');
            return res.status(503).json({ error: 'Serviço não configurado corretamente.' });
        }
        const a = Buffer.from(providedSecret, 'utf8');
        const b = Buffer.from(secret, 'utf8');
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
            return next();
        }
        console.warn(`🚨 [SECURITY] Tentativa não autorizada em /appointments/confirm — IP: ${req.ip}`);
        return res.status(403).json({ error: 'Acesso não autorizado.' });
    }

    // Sem x-internal-secret: exige sessão autenticada válida (ex: NewAppointmentModal no Dashboard)
    if (req.headers.authorization?.startsWith('Bearer ')) {
        return requireAuth(req, res, next);
    }

    console.warn(`🚨 [SECURITY] Tentativa sem credenciais em /appointments/confirm — IP: ${req.ip}`);
    return res.status(403).json({ error: 'Acesso não autorizado.' });
};

// --- ROTAS PÚBLICAS (Server-to-Server) / DASHBOARD ---
router.post('/appointments/confirm',
    appointmentRateLimit,
    requireInternalSecretOrAuth,
    sendAppointmentConfirmation
);

// --- ROTAS PROTEGIDAS (DASHBOARD) ---
// Nota: requireAuth aplicado diretamente na rota (nunca router.use no prefixo raiz /api/v1,
// para não interceptar rotas públicas de outros routers montados depois, como /cloud/google/callback).
router.post("/campaigns/send", requireAuth, createCampaign);
router.post("/campaigns/test-send", requireAuth, sendCampaignTest);
router.post("/campaigns/ai-rewrite", requireAuth, aiRewriteCampaignCopy);
router.post("/campaigns/:id/status", requireAuth, updateCampaignStatus);
router.post("/campaigns/:id/retry", requireAuth, retryCampaign);
router.get("/campaigns/:id/report", requireAuth, getCampaignReport);
router.delete("/campaigns/:id", requireAuth, deleteCampaign);

export default router;
