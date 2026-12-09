
import express from "express";
import { createClient } from "@supabase/supabase-js";
import { sendMessage, sendPollVote, sendReaction, deleteMessage, markChatAsRead, subscribeToPresence, refreshContactPic } from "../controllers/whatsappController.js";
import { requireAuth, requireSessionTenant } from "../middleware/auth.js";
import { validate } from "../middleware/validator.js";
import { MessageSendSchema } from "../lib/schemas.js";
import { normalizeJid } from "../utils/wppParsers.js";

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

router.use(requireAuth);
router.use(requireSessionTenant);

// Enviar Mensagem (Origem Humana via Tela do Wancora CRM — validado via Zod)
router.post("/send", validate(MessageSendSchema), async (req, res) => {
  const { 
      sessionId, to, text, type, url, driveFileId, caption, 
      poll, location, contact, product, card, ptt, mimetype, fileName, quoted
  } = req.body || {};
  
  const companyId = req.user.companyId;
  
  if (!sessionId || !to) {
      return res.status(400).json({ error: "SessionId e Destinatário são obrigatórios" });
  }

  try {
    const cleanTo = normalizeJid(to);
    
    // Payload padronizado (origin: 'human_web' pausa a IA automaticamente no Redis)
    const payload = {
        sessionId,
        to: cleanTo,
        type: type || 'text',
        content: text,
        url, driveFileId, caption, poll, location, contact, product, card, ptt, mimetype, fileName, quoted,
        companyId,
        origin: 'human_web'
    };

    // 1. Envio via Controller/Service
    const sentMsg = await sendMessage(payload);
    
    // 2. Salvamento Otimista (Critical Path)
    if (companyId && sentMsg?.key) {
        
        let leadId = null;
        const phoneClean = cleanTo.split('@')[0].replace(/\D/g, '');
        const { data: lead } = await supabase.from("leads").select("id").eq("phone", phoneClean).eq("company_id", companyId).maybeSingle();
        if (lead) leadId = lead.id;

        let displayContent = text || caption || (payload.type === 'document' && fileName ? fileName : `[${payload.type}]`);
        
        if (payload.type === 'poll' && poll) {
            const rawSecret = sentMsg?.message?.messageContextInfo?.messageSecret;
            const messageSecret = rawSecret ? Buffer.from(rawSecret).toString('base64') : undefined;
            displayContent = JSON.stringify({
                ...poll,
                ...(messageSecret ? { messageSecret } : {})
            });
        }
        else if (payload.type === 'location' && location) displayContent = JSON.stringify(location);
        else if (payload.type === 'contact' && contact) displayContent = JSON.stringify(contact);
        else if (payload.type === 'card' && card) displayContent = JSON.stringify(card);
        else if (payload.type === 'pix') displayContent = text || url || '[PIX]';

        const { data: savedRow, error: upsertErr } = await supabase.from("messages").upsert({
            company_id: companyId,
            lead_id: leadId,
            session_id: sessionId,
            remote_jid: cleanTo,
            whatsapp_id: sentMsg.key.id,
            from_me: true,
            message_type: payload.type,
            content: displayContent,
            media_url: url,
            status: "sent",
            created_at: new Date()
        }, { onConflict: 'remote_jid, whatsapp_id' }).select('id').maybeSingle();
        if (upsertErr) console.warn(`⚠️ [MESSAGE SEND] Falha ao salvar otimisticamente em messages:`, upsertErr.message);

        return res.json({ success: true, id: sentMsg?.key?.id, dbId: savedRow?.id || null });
    }

    res.json({ success: true, id: sentMsg?.key?.id, dbId: null });

  } catch (error) {
    console.error("❌ Erro ao enviar mensagem:", error);
    res.status(500).json({ error: "Falha no envio: " + (error.message || error) });
  }
});

// Votar em Enquete
router.post("/vote", async (req, res) => {
    const { sessionId, remoteJid, pollId, optionId } = req.body;
    const companyId = req.user.companyId;
    
    if(!pollId || optionId === undefined) {
        return res.status(400).json({ error: "PollId e OptionId obrigatórios" });
    }

    try {
        await sendPollVote(sessionId, companyId, remoteJid, pollId, optionId);
        res.json({ success: true });
    } catch (error) {
        console.error("Erro ao votar:", error);
        res.status(500).json({ error: error.message });
    }
});

// Reagir
router.post("/react", async (req, res) => {
    const { sessionId, remoteJid, msgId, reaction } = req.body;
    const companyId = req.user.companyId;
    try {
        await sendReaction(sessionId, companyId, remoteJid, msgId, reaction);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Deletar Mensagem
router.post("/delete", async (req, res) => {
    const { sessionId, remoteJid, msgId, everyone } = req.body;
    const companyId = req.user.companyId;
    try {
        await deleteMessage(sessionId, companyId, remoteJid, msgId, everyone);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Marcar como Lido & Presença
router.post("/read", async (req, res) => {
    const { sessionId, remoteJid } = req.body;
    const companyId = req.user.companyId;
    try {
        await markChatAsRead(sessionId, companyId, remoteJid);
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false });
    }
});

// Forçar Inscrição de Presença (Online Status)
router.post("/presence", async (req, res) => {
    const { sessionId, remoteJid } = req.body;
    if (!sessionId || !remoteJid) return res.status(400).json({ error: "Faltam parâmetros" });

    try {
        await subscribeToPresence(sessionId, remoteJid);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// 📸 Foto de perfil on-demand (Gatilho em Tempo Real)
router.post("/contacts/refresh-pic", refreshContactPic);

export default router;
