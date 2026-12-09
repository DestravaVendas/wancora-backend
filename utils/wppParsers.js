
// Helpers para tratamento de dados do WhatsApp e Proto Parsing

export const normalizeJid = (jid) => {
    if (!jid) return null;
    
    // Converte para string se vier como número e remove espaços
    const jidStr = String(jid).trim();

    // Se for broadcast de status
    if (jidStr === 'status@broadcast') return jidStr;
    
    // Trata JIDs com '@' (Ex: 55119999:12@s.whatsapp.net ou 55119999@c.us)
    if (jidStr.includes('@')) {
        const [rawUser, rawDomain] = jidStr.split('@');
        const user = rawUser.split(':')[0];
        let domain = (rawDomain || '').split(':')[0];
        if (domain === 'c.us') domain = 's.whatsapp.net';

        if (domain === 'g.us' || domain === 's.whatsapp.net' || domain === 'lid' || domain === 'newsletter') {
            return `${user}@${domain}`;
        }
        return `${user}@${domain}`;
    }

    // FIX CRÍTICO: Se não tem @ e parece um número, adiciona o domínio padrão
    // Isso impede o erro "jidDecode undefined" no Baileys
    const cleanNumber = jidStr.split(':')[0].replace(/\D/g, '');
    if (cleanNumber.length > 5) { 
        return `${cleanNumber}@s.whatsapp.net`;
    }

    return jidStr; // Fallback se não bater padrões
};

// Desenrola mensagens complexas aninhadas (ViewOnce, Ephemeral, Edited, DocumentWithCaption)
export const unwrapMessage = (msg) => {
    if (!msg?.message) return msg;
    let content = msg.message;

    for (let depth = 0; depth < 5 && content; depth++) {
        if (content?.ephemeralMessage?.message) {
            content = content.ephemeralMessage.message;
        } else if (content?.viewOnceMessage?.message) {
            content = content.viewOnceMessage.message;
        } else if (content?.viewOnceMessageV2?.message) {
            content = content.viewOnceMessageV2.message;
        } else if (content?.viewOnceMessageV2Extension?.message) {
            content = content.viewOnceMessageV2Extension.message;
        } else if (content?.documentWithCaptionMessage?.message) {
            content = content.documentWithCaptionMessage.message;
        } else if (content?.editedMessage) {
            const inner = content.editedMessage.message?.protocolMessage?.editedMessage || content.editedMessage.message;
            if (!inner || inner === content) break;
            content = inner;
        } else {
            break;
        }
    }

    return { ...msg, message: content || msg.message };
};

// Extrai detalhes estruturados de respostas interativas (Botões, Listas, Carrossel)
export const extractInteractiveReply = (msg) => {
    if (!msg) return null;

    if (msg.buttonsResponseMessage) {
        return {
            type: 'button',
            id: msg.buttonsResponseMessage.selectedButtonId || null,
            text: msg.buttonsResponseMessage.selectedDisplayText || msg.buttonsResponseMessage.selectedButtonId || null
        };
    }

    if (msg.listResponseMessage) {
        return {
            type: 'list',
            id: msg.listResponseMessage.singleSelectReply?.selectedRowId || null,
            text: msg.listResponseMessage.title || msg.listResponseMessage.singleSelectReply?.selectedRowId || null
        };
    }

    if (msg.templateButtonReplyMessage) {
        return {
            type: 'template_button',
            id: msg.templateButtonReplyMessage.selectedId || null,
            text: msg.templateButtonReplyMessage.selectedDisplayText || msg.templateButtonReplyMessage.selectedId || null
        };
    }

    if (msg.interactiveResponseMessage) {
        const nf = msg.interactiveResponseMessage.nativeFlowResponseMessage;
        let parsedId = null;
        let parsedText = msg.interactiveResponseMessage.body?.text || null;
        if (nf?.paramsJson) {
            try {
                const parsed = JSON.parse(nf.paramsJson);
                parsedId = parsed.id || parsed.selected_id || null;
                parsedText = parsedText || parsed.display_text || parsed.title || parsed.id || null;
            } catch {}
        }
        return {
            type: 'interactive',
            id: parsedId,
            text: parsedText
        };
    }

    return null;
};

// Extrai o texto legível de qualquer tipo de mensagem
export const getBody = (msg) => {
    if (!msg) return null; // Retorna null em vez de string vazia para facilitar filtragem
    
    // Texto Puro
    if (msg.conversation) return msg.conversation;
    if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text;

    // Respostas de Botões / Listas / Interativos (texto limpo, sem JSON cru)
    const interactive = extractInteractiveReply(msg);
    if (interactive?.text) return interactive.text;
    
    // Legendas de Mídia
    if (msg.imageMessage?.caption) return msg.imageMessage.caption;
    if (msg.videoMessage?.caption) return msg.videoMessage.caption;
    if (msg.documentMessage?.caption) return msg.documentMessage.caption;
    
    // Enquetes (Criação)
    if (msg.pollCreationMessageV3) return msg.pollCreationMessageV3.name;
    if (msg.pollCreationMessageV2) return msg.pollCreationMessageV2.name;
    if (msg.pollCreationMessage) return msg.pollCreationMessage.name;
    
    // Locations
    if (msg.locationMessage) return "Loc: " + (msg.locationMessage.degreesLatitude + ", " + msg.locationMessage.degreesLongitude);
    if (msg.liveLocationMessage) return "Loc: " + (msg.liveLocationMessage.degreesLatitude + ", " + msg.liveLocationMessage.degreesLongitude);

    // Contatos
    if (msg.contactMessage) return msg.contactMessage.displayName;

    // Produtos (NOVO)
    if (msg.productMessage) {
        return `Produto: ${msg.productMessage.product?.title || 'Ver produto'}`;
    }

    // Sticker
    if (msg.stickerMessage) return "Figurinha";

    // --- TIPOS TÉCNICOS QUE NÃO DEVEM VIRAR MENSAGEM ---
    if (msg.protocolMessage) return null; // Delete, History Sync, etc
    if (msg.reactionMessage) return null; // Reação não é texto
    if (msg.pollUpdateMessage) return null; // Voto não é texto
    if (msg.keepInChatMessage) return null; 
    if (msg.pinInChatMessage) return null;

    return null; 
};

export const getContentType = (message) => {
    if (!message) return null;
    const keys = Object.keys(message);
    // Ignora chaves de metadados
    const key = keys.find(k => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage' && (k === 'conversation' || k.endsWith('Message')));
    return key;
};
