import baileysAdapter from './adapters/baileysAdapter.js';

const adapters = {
    baileys: baileysAdapter
};

const getAdapter = (provider = process.env.WHATSAPP_PROVIDER || 'baileys') => {
    return adapters[provider] || baileysAdapter;
};

/**
 * Facade única de comunicação com o WhatsApp.
 * Permite trocar o motor (Baileys -> evolution-go) sem alterar IA, Debounce ou Rotas.
 */
export const whatsappGateway = {
    registerAdapter(name, adapter) {
        adapters[name] = adapter;
    },

    async send(payload, provider) {
        return getAdapter(provider).send(payload);
    },

    async sendText(params, provider) {
        return getAdapter(provider).sendText(params);
    },

    async markRead(sessionId, jid, messageId, provider) {
        return getAdapter(provider).markRead(sessionId, jid, messageId);
    },

    async markPlayed(sessionId, jid, messageId, provider) {
        return getAdapter(provider).markPlayed(sessionId, jid, messageId);
    },

    async react(sessionId, jid, messageId, emoji, provider) {
        return getAdapter(provider).react(sessionId, jid, messageId, emoji);
    }
};

export default whatsappGateway;
