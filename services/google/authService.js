
import { google } from 'googleapis';
import crypto from 'crypto';
import { createClient } from "@supabase/supabase-js";

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000; // 15 minutos

const getStateSecret = () => {
    const secret = process.env.INTERNAL_API_SECRET || process.env.GOOGLE_CLIENT_SECRET;
    if (!secret) throw new Error('Segredo HMAC não configurado para OAuth state.');
    return secret;
};

/**
 * Assina companyId + timestamp com HMAC-SHA256 para prevenir OAuth State Forgery (CSRF/hijacking)
 */
export const signOAuthState = (companyId) => {
    const payload = `${companyId}.${Date.now()}`;
    const sig = crypto.createHmac('sha256', getStateSecret()).update(payload).digest('hex');
    return `${payload}.${sig}`;
};

/**
 * Verifica assinatura HMAC-SHA256 e expiração do OAuth state, retornando companyId autenticado
 */
export const verifyOAuthState = (state) => {
    if (!state || typeof state !== 'string') throw new Error('State OAuth ausente.');
    const parts = state.split('.');
    if (parts.length !== 3) throw new Error('State OAuth malformado ou não assinado.');
    const [companyId, tsStr, providedSig] = parts;
    const ts = Number(tsStr);
    if (!companyId || !Number.isFinite(ts)) throw new Error('State OAuth inválido.');
    if (Date.now() - ts > OAUTH_STATE_TTL_MS) throw new Error('Sessão OAuth expirada. Tente conectar novamente.');

    const expectedSig = crypto.createHmac('sha256', getStateSecret()).update(`${companyId}.${tsStr}`).digest('hex');
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new Error('Assinatura do state OAuth inválida.');
    }
    return companyId;
};

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const SCOPES = [
    'https://www.googleapis.com/auth/drive',        // Acesso total (Upload/List/Download)
    'https://www.googleapis.com/auth/userinfo.email' // Identificar usuário
];

/**
 * Factory para criar cliente OAuth
 */
const createOAuthClient = () => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.GOOGLE_REDIRECT_URI) {
        throw new Error("Credenciais do Google não configuradas no .env");
    }
    return new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        process.env.GOOGLE_REDIRECT_URI
    );
};

/**
 * Gera URL de Login para o usuário
 */
export const generateAuthUrl = (companyId) => {
    const oauth2Client = createOAuthClient();
    
    // state assinado com HMAC-SHA256 + timestamp para impedir OAuth State Forgery
    return oauth2Client.generateAuthUrl({
        access_type: 'offline', // CRÍTICO: Garante o refresh_token
        scope: SCOPES,
        state: signOAuthState(companyId),
        prompt: 'consent' // Força tela de permissão para garantir refresh_token
    });
};

/**
 * Troca código por tokens e salva no banco
 */
export const handleAuthCallback = async (code, companyId) => {
    const oauth2Client = createOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);

    if (!tokens.refresh_token) {
        console.warn(`[GOOGLE] Refresh Token não retornado para company ${companyId}. Revogue acesso e tente novamente.`);
        // Nota: Google só envia refresh_token na primeira vez. Se perder, usuário precisa revogar acesso no Google Account.
    }

    // Identifica usuário
    oauth2Client.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
    const { data: userInfo } = await oauth2.userinfo.get();

    // Upsert Tokens
    const payload = {
        company_id: companyId,
        email: userInfo.email,
        access_token: tokens.access_token,
        token_type: tokens.token_type,
        expiry_date: tokens.expiry_date,
        updated_at: new Date()
    };

    // Só atualiza refresh_token se vier um novo (para não sobrescrever com null em re-auths parciais)
    if (tokens.refresh_token) {
        payload.refresh_token = tokens.refresh_token;
    }

    const { error } = await supabase
        .from('integrations_google')
        .upsert(payload, { onConflict: 'company_id' });

    if (error) throw error;
    return userInfo;
};

/**
 * Obtém cliente autenticado (Auto-Refresh)
 * @param {string} companyId 
 * @returns {Promise<google.auth.OAuth2>}
 */
export const getAuthenticatedClient = async (companyId) => {
    const { data: config } = await supabase
        .from('integrations_google')
        .select('*')
        .eq('company_id', companyId)
        .single();

    if (!config || !config.refresh_token) {
        throw new Error("Integração com Google Drive não encontrada ou inválida.");
    }

    const oauth2Client = createOAuthClient();
    
    oauth2Client.setCredentials({
        access_token: config.access_token,
        refresh_token: config.refresh_token,
        expiry_date: config.expiry_date,
        token_type: config.token_type
    });

    // Interceptor para salvar novo access_token (e rotação de refresh_token) com proteção try/catch
    oauth2Client.on('tokens', async (tokens) => {
        try {
            if (tokens.access_token || tokens.refresh_token) {
                console.log(`🔄 [GOOGLE] Token renovado para ${companyId}`);
                const updatePayload = {
                    updated_at: new Date(),
                    ...(tokens.access_token ? { access_token: tokens.access_token } : {}),
                    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
                    ...(tokens.expiry_date ? { expiry_date: tokens.expiry_date } : {}),
                };
                await supabase.from('integrations_google')
                    .update(updatePayload)
                    .eq('company_id', companyId);
            }
        } catch (err) {
            console.error(`❌ [GOOGLE] Erro ao persistir token renovado (${companyId}):`, err?.message || err);
        }
    });

    return oauth2Client;
};
