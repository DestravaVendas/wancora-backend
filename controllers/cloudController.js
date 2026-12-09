
import { generateAuthUrl, handleAuthCallback, verifyOAuthState } from "../services/google/authService.js";
import { syncDriveFiles, uploadFile, getFileStream, getStorageQuota, createFolder, deleteFiles, searchLiveFiles, listRemoteFolder, importFilesToCache, convertDocxToHtml, emptyTrash, removeFilesFromCache, getFileBuffer } from "../services/google/driveService.js";
import { sendMessage } from "../services/baileys/sender.js";
import { getSessionId } from "./whatsappController.js";
import { createClient } from "@supabase/supabase-js";
import { Logger } from "../utils/logger.js"; // IMPORT LOGGER

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

export const connectDrive = async (req, res) => {
    const companyId = req.user.companyId;
    console.log(`🔌 [CLOUD] Iniciando conexão Drive para empresa: ${companyId}`);
    try {
        const url = generateAuthUrl(companyId);
        res.json({ url });
    } catch (e) {
        Logger.error('cloud', 'Erro ao gerar URL de Auth', { error: e.message, stack: e.stack }, companyId);
        res.status(500).json({ error: e.message });
    }
};

export const callbackDrive = async (req, res) => {
    const { code, state } = req.query;
    const frontendBaseUrl = (process.env.FRONTEND_URL || 'https://wancora-crm.netlify.app').replace(/\/+$/, '');
    try {
        if (!code || !state) throw new Error(`Parâmetros inválidos do Google.`);
        const companyId = verifyOAuthState(state);
        const userInfo = await handleAuthCallback(code, companyId);
        syncDriveFiles(companyId).catch(err => Logger.error('cloud', 'Initial Sync Error', { error: err.message, stack: err.stack }, companyId));
        res.redirect(`${frontendBaseUrl}/cloud?google=success&email=${encodeURIComponent(userInfo.email)}`);
    } catch (e) {
        Logger.error('cloud', 'Callback Auth Failed', { error: e.message, stack: e.stack });
        // Evita XSS refletido: nunca envia e.message como HTML
        res.redirect(`${frontendBaseUrl}/cloud?google=error`);
    }
};

export const listFiles = async (req, res) => {
    const companyId = req.user.companyId;
    const folderId = req.body?.folderId ?? req.query?.folderId;
    const isTrash = String(req.body?.isTrash ?? req.query?.isTrash ?? 'false'); 

    try {
        if (isTrash === 'true') {
            const trashFiles = await syncDriveFiles(companyId, null, true);
            return res.json({ files: trashFiles, source: 'live' });
        }

        // Modo Normal: Cache + Sync Background
        let query = supabase.from('drive_cache').select('*').eq('company_id', companyId);
        
        if (folderId && folderId !== 'null') query = query.eq('parent_id', folderId);
        else query = query.is('parent_id', null); 

        let { data: cached } = await query;

        // Se cache vazio, tenta sync imediato
        if ((!cached || cached.length === 0)) {
             const freshFiles = await syncDriveFiles(companyId, folderId === 'null' ? null : folderId);
             
             if (freshFiles && freshFiles.length > 0) {
                 cached = freshFiles.map(f => ({
                    id: f.id, 
                    google_id: f.id,
                    name: f.name,
                    mime_type: f.mimeType,
                    web_view_link: f.webViewLink,
                    thumbnail_link: f.thumbnailLink,
                    size: f.size,
                    is_folder: f.mimeType === 'application/vnd.google-apps.folder',
                    updated_at: f.modifiedTime
                 }));
             }
        } else {
             // Trigger sync background para limpar fantasmas
             syncDriveFiles(companyId, folderId === 'null' ? null : folderId).catch(() => {});
        }

        res.json({ files: cached || [], source: 'hybrid' });
    } catch (e) {
        Logger.error('cloud', 'Erro listFiles', { error: e.message, stack: e.stack }, companyId);
        res.status(500).json({ error: e.message });
    }
};

export const searchDrive = async (req, res) => {
    const { query } = req.body;
    const companyId = req.user.companyId;
    if (!query) return res.status(400).json({ error: "Query vazia." });
    try {
        const files = await searchLiveFiles(companyId, query);
        res.json({ files });
    } catch (e) {
        Logger.error('cloud', 'Search Error', { error: e.message, query }, companyId);
        res.status(500).json({ error: e.message });
    }
};

export const listRemoteFiles = async (req, res) => {
    const { folderId } = req.body;
    const companyId = req.user.companyId;
    try {
        const files = await listRemoteFolder(companyId, folderId);
        res.json({ files });
    } catch (e) {
        Logger.error('cloud', 'Remote List Error', { error: e.message, folderId }, companyId);
        res.status(500).json({ error: e.message });
    }
};

export const importDriveFiles = async (req, res) => {
    const { files, currentFolderId } = req.body || {}; 
    const companyId = req.user.companyId;
    if (!Array.isArray(files) || files.length === 0 || files.length > 200) {
        return res.status(400).json({ error: "Lista de arquivos inválida (mín. 1, máx. 200)." });
    }
    
    try {
        const count = await importFilesToCache(companyId, files, currentFolderId);
        res.json({ success: true, count });
    } catch (e) {
        Logger.error('cloud', 'Erro Import Files', { error: e.message, stack: e.stack }, companyId);
        res.status(500).json({ error: e.message });
    }
};

export const convertDocument = async (req, res) => {
    const { fileId } = req.body;
    const companyId = req.user.companyId;
    try {
        const result = await convertDocxToHtml(companyId, fileId);
        res.json({ success: true, ...result });
    } catch (e) {
        Logger.error('cloud', 'Erro Convert Docx', { error: e.message, fileId, stack: e.stack }, companyId);
        res.status(500).json({ error: e.message });
    }
};

export const downloadFileContent = async (req, res) => {
    const { fileId } = req.body;
    const companyId = req.user.companyId;
    try {
        // Reutiliza getFileBuffer que já trata conversão de Google Sheets para XLSX
        const fileData = await getFileBuffer(companyId, fileId);
        
        if (fileData.isLargeFile) {
            return res.status(400).json({ error: "Arquivo muito grande para edição online." });
        }

        // Retorna como base64 para facilitar o transporte via JSON
        const base64 = fileData.buffer.toString('base64');
        
        res.json({ 
            success: true, 
            base64, 
            filename: fileData.fileName,
            mimeType: fileData.mimeType 
        });
    } catch (e) {
        Logger.error('cloud', 'Erro Download Content', { error: e.message, fileId, stack: e.stack }, companyId);
        res.status(500).json({ error: e.message });
    }
};

export const syncNow = async (req, res) => {
    const companyId = req.user.companyId;
    try {
        const files = await syncDriveFiles(companyId);
        res.json({ success: true, count: files.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const uploadFileToDrive = async (req, res) => {
    const { name, folderId } = req.body;
    const companyId = req.user.companyId;
    const file = req.file;
    if (!file) return res.status(400).json({ error: "Arquivo ausente." });

    try {
        const fileData = await uploadFile(companyId, file.buffer, name || file.originalname, file.mimetype, folderId === 'null' ? null : folderId);
        res.json({ success: true, file: fileData });
    } catch (e) { 
        Logger.error('cloud', 'Erro Upload', { error: e.message, stack: e.stack }, companyId);
        res.status(500).json({ error: e.message }); 
    }
};

export const getQuota = async (req, res) => {
    const companyId = req.user.companyId;
    try {
        const quota = await getStorageQuota(companyId);
        res.json({ success: true, quota });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const createNewFolder = async (req, res) => {
    const { name, parentId } = req.body || {};
    const companyId = req.user.companyId;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 200) {
        return res.status(400).json({ error: "Nome da pasta inválido." });
    }
    try {
        const folder = await createFolder(companyId, name.trim(), parentId);
        res.json({ success: true, folder });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const deleteItems = async (req, res) => {
    const { fileIds } = req.body || {};
    const companyId = req.user.companyId;
    if (!Array.isArray(fileIds) || fileIds.length === 0 || fileIds.length > 200) {
        return res.status(400).json({ error: "Lista fileIds inválida." });
    }
    try {
        await deleteFiles(companyId, fileIds);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const removeImportedFiles = async (req, res) => {
    const { fileIds } = req.body || {};
    const companyId = req.user.companyId;
    if (!Array.isArray(fileIds) || fileIds.length === 0 || fileIds.length > 200) {
        return res.status(400).json({ error: "Lista fileIds inválida." });
    }
    try {
        await removeFilesFromCache(companyId, fileIds);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const emptyTrashItems = async (req, res) => {
    const companyId = req.user.companyId;
    try {
        await emptyTrash(companyId);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

const MAX_WA_SEND_BYTES = 40 * 1024 * 1024; // 40MB anti-OOM

export const sendFileToContact = async (req, res) => {
    const { fileId, to, caption } = req.body || {};
    const companyId = req.user.companyId;
    if (!fileId || !to) return res.status(400).json({ error: "FileId e Destinatário obrigatórios" });

    let tempStoragePath = null;
    try {
        const sessionId = await getSessionId(companyId);
        if (!sessionId) return res.status(503).json({ error: "WhatsApp desconectado." });

        const { stream, fileName, mimeType, size } = await getFileStream(companyId, fileId);
        if (Number(size || 0) > MAX_WA_SEND_BYTES) {
            stream?.destroy?.();
            return res.status(413).json({ error: "Arquivo excede o limite de 40MB para envio direto via WhatsApp." });
        }

        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of stream) {
            totalBytes += chunk.length;
            if (totalBytes > MAX_WA_SEND_BYTES) {
                stream?.destroy?.();
                return res.status(413).json({ error: "Arquivo excede o limite de 40MB para envio direto via WhatsApp." });
            }
            chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks);

        let type = 'document';
        if (mimeType.startsWith('image/')) type = 'image';
        else if (mimeType.startsWith('video/')) type = 'video';
        else if (mimeType.startsWith('audio/')) type = 'audio';

        const payload = {
            sessionId,
            to,
            type,
            companyId,
            caption: caption || fileName,
            fileName: fileName,
            mimetype: mimeType,
            origin: 'human_web'
        };

        const safeFileName = String(fileName || 'arquivo').replace(/[^a-zA-Z0-9._-]/g, '_');
        tempStoragePath = `${companyId}/temp_${Date.now()}_${safeFileName}`;
        const { error: uploadErr } = await supabase.storage.from('chat-media').upload(tempStoragePath, buffer, { contentType: mimeType });
        if (uploadErr) {
            throw new Error(`Falha ao preparar mídia temporária: ${uploadErr.message}`);
        }
        const { data: publicData } = supabase.storage.from('chat-media').getPublicUrl(tempStoragePath);
        
        payload.url = publicData.publicUrl;
        await sendMessage(payload);

        res.json({ success: true, message: "Arquivo enviado para o WhatsApp." });
    } catch (e) { 
        Logger.error('cloud', 'Erro Send File to WA', { error: e.message, stack: e.stack }, companyId);
        res.status(500).json({ error: e.message }); 
    } finally {
        if (tempStoragePath) {
            supabase.storage.from('chat-media').remove([tempStoragePath]).catch(() => {});
        }
    }
};
