
import { sessions } from './connection.js';
import { normalizeJid, upsertContact, upsertMessage } from '../crm/sync.js';
import { assertSafeExternalUrl } from '../../utils/urlGuard.js';
import axios from 'axios';

// --- COMUNIDADES & GRUPOS ---

/**
 * Cria uma Comunidade (Grupo Pai)
 */
export const createCommunity = async (sessionId, companyId, subject, description) => {
    const session = sessions.get(sessionId);
    if (!session?.sock) throw new Error("Sessão desconectada.");

    // Criação de comunidade é similar a grupo, mas com linkedParent null inicial
    const group = await session.sock.groupCreate(subject, []);
    
    // Atualiza descrição (opcional)
    if (description) {
        await session.sock.groupUpdateDescription(group.id, description);
    }

    // 1. Salva no banco marcando como comunidade
    await upsertContact(group.id, companyId, subject, null, true, null, false, null, { is_community: true });

    // 2. INJEÇÃO DE MENSAGEM DE SISTEMA (CRÍTICO)
    // A RPC get_my_chat_list filtra contatos que não tem mensagens.
    // Inserimos uma mensagem "fake" para garantir que a comunidade apareça na lista.
    await upsertMessage({
        company_id: companyId,
        session_id: sessionId,
        remote_jid: group.id,
        whatsapp_id: `sys-comm-${Date.now()}`,
        from_me: true,
        content: `Comunidade "${subject}" criada.`,
        message_type: 'protocol', // Tipo especial para não quebrar UI
        status: 'read',
        created_at: new Date()
    });

    return group;
};

export const createGroup = async (sessionId, companyId, subject, participants) => {
    const session = sessions.get(sessionId);
    if (!session?.sock) throw new Error("Sessão desconectada.");

    const pJids = participants.map(p => normalizeJid(p));
    const group = await session.sock.groupCreate(subject, pJids);
    
    await upsertContact(group.id, companyId, subject, null, true);

    // Injeta mensagem de sistema para grupo também
    await upsertMessage({
        company_id: companyId,
        session_id: sessionId,
        remote_jid: group.id,
        whatsapp_id: `sys-group-${Date.now()}`,
        from_me: true,
        content: `Grupo "${subject}" criado.`,
        message_type: 'protocol',
        status: 'read',
        created_at: new Date()
    });

    return group;
};

export const manageGroupParticipants = async (sessionId, groupId, action, participants) => {
    const session = sessions.get(sessionId);
    if (!session?.sock) throw new Error("Sessão desconectada.");

    const pJids = participants.map(p => normalizeJid(p));
    const response = await session.sock.groupParticipantsUpdate(normalizeJid(groupId), pJids, action);
    return response;
};

export const updateGroupSettings = async (sessionId, groupId, action, value) => {
    const session = sessions.get(sessionId);
    if (!session?.sock) throw new Error("Sessão desconectada.");
    
    const jid = normalizeJid(groupId);

    if (action === 'subject') {
        await session.sock.groupUpdateSubject(jid, value);
        const { companyId } = session; 
        if (companyId) await upsertContact(jid, companyId, value, null, true);
    } 
    else if (action === 'description') {
        await session.sock.groupUpdateDescription(jid, value);
    }
    else if (action === 'locked') {
        await session.sock.groupSettingUpdate(jid, value ? 'locked' : 'unlocked');
    }
    else if (action === 'announcement') {
        await session.sock.groupSettingUpdate(jid, value ? 'announcement' : 'not_announcement');
    }
    
    return { success: true };
};

export const updateGroupPicture = async (sessionId, groupId, imageUrl) => {
    const session = sessions.get(sessionId);
    if (!session?.sock) throw new Error("Sessão desconectada.");
    
    const jid = normalizeJid(groupId);

    try {
        assertSafeExternalUrl(imageUrl);
        const response = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 10000 });
        const buffer = Buffer.from(response.data);

        await session.sock.updateProfilePicture(jid, buffer);
        
        const { companyId } = session;
        if (companyId) {
            await upsertContact(jid, companyId, null, imageUrl, false); 
        }

        return { success: true };
    } catch (e) {
        console.error("Erro ao atualizar foto:", e);
        throw new Error("Falha ao atualizar imagem.");
    }
};

export const getGroupInviteCode = async (sessionId, groupId) => {
    const session = sessions.get(sessionId);
    if (!session?.sock) throw new Error("Sessão desconectada.");
    
    const code = await session.sock.groupInviteCode(normalizeJid(groupId));
    return `https://chat.whatsapp.com/${code}`;
};
