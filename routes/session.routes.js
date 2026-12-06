
import express from "express";
import { createClient } from "@supabase/supabase-js";
// CHANGE: Importando do Controller validado para manter o padrão MVC
import { startSession, deleteSession, requestPairingCode, purgeSessionData } from "../controllers/whatsappController.js";
import { requireAuth, requireSessionTenant } from "../middleware/auth.js";

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// Middleware de Auth Geral (requireSessionTenant aplicado por rota para enxergar req.params.sessionId)
router.use(requireAuth);

// Iniciar Conexão / Gerar QR Code
router.post("/start", requireSessionTenant, async (req, res) => {
  const { sessionId } = req.body;
  const companyId = req.user.companyId;
  
  if (!sessionId) {
    return res.status(400).json({ error: "Dados incompletos (sessionId faltando)" });
  }

  // Fire and Forget: O Controller gerencia o log e o início
  startSession(sessionId, companyId).catch(err => {
    console.error(`❌ Erro fatal ao iniciar sessão ${sessionId}:`, err);
  });
  
  res.status(200).json({ message: "Processo de conexão iniciado." });
});

// Mobile Pairing Code Endpoint
router.post("/pairing-code", requireSessionTenant, requestPairingCode);

// Logout / Desconectar (com limpeza seletiva opcional)
router.post("/logout", requireSessionTenant, async (req, res) => {
  const { sessionId, cleanupOptions } = req.body;
  const companyId = req.user.companyId;
  try {
    await deleteSession(sessionId, companyId);

    let purged = null;
    if (cleanupOptions && typeof cleanupOptions === 'object') {
      purged = await purgeSessionData(sessionId, companyId, cleanupOptions);
    }

    await supabase.from("instances")
        .update({ status: 'disconnected', qrcode_url: null, sync_status: null, sync_percent: 0 })
        .eq('session_id', sessionId)
        .eq('company_id', companyId);

    res.json({ message: "Sessão desconectada com sucesso.", purged });
  } catch (error) {
    console.error("Erro no logout:", error);
    res.status(500).json({ error: error.message });
  }
});

// Status
router.get("/status/:sessionId", requireSessionTenant, async (req, res) => {
  const { sessionId } = req.params;
  const companyId = req.user.companyId;

  const { data, error } = await supabase.from("instances")
      .select("*")
      .eq("session_id", sessionId)
      .eq("company_id", companyId)
      .maybeSingle();
      
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ status: "not_found" });
  res.json(data);
});

export default router;
