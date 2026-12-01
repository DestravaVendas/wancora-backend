import {
    sendMessage as baileysSendMessage,
    markMessageAsRead,
    markMessageAsPlayed,
    sendReaction
} from '../../baileys/sender.js';

/**
 * Adapter oficial do motor Baileys para a interface WhatsAppGateway.
 * Mantém a camada de IA e rotas 100% desacopladas do motor de WhatsApp.
 */
export const baileysAdapter = {
    name: 'baileys',

    async send(payload) {
        return baileysSendMessage(payload);
    },

    async sendText({ sessionId, companyId, to, text, timingConfig, origin = 'ai' }) {
        return baileysSendMessage({
            sessionId,
            companyId,
            to,
            type: 'text',
            content: text,
            timingConfig,
            origin
        });
    },

    async markRead(sessionId, jid, messageId) {
        return markMessageAsRead(sessionId, jid, messageId);
    },

    async markPlayed(sessionId, jid, messageId) {
        return markMessageAsPlayed(sessionId, jid, messageId);
    },

    async react(sessionId, jid, messageId, emoji) {
        return sendReaction(sessionId, jid, messageId, emoji);
    }
};

export default baileysAdapter;
