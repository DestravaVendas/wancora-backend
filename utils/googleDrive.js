import { google } from 'googleapis';
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

/**
 * Retorna um cliente autenticado do Google Drive para a empresa
 */
export const getDriveClient = async (companyId) => {
    try {
        const { data: integration, error } = await supabase
            .from('integrations_google')
            .select('*')
            .eq('company_id', companyId)
            .maybeSingle();

        if (error || !integration) {
            console.error(`❌ [DRIVE] Integração não encontrada para empresa ${companyId}`);
            return null;
        }

        const oauth2Client = new google.auth.OAuth2(
            process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_DRIVE_CLIENT_ID,
            process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_DRIVE_CLIENT_SECRET
        );

        oauth2Client.setCredentials({
            access_token: integration.access_token,
            refresh_token: integration.refresh_token,
            expiry_date: integration.expiry_date,
            token_type: integration.token_type
        });

        // Verifica se o token expirou e renova se necessário (protegido contra UnhandledPromiseRejection)
        oauth2Client.on('tokens', async (tokens) => {
            try {
                const patch = {
                    access_token: tokens.access_token,
                    expiry_date: tokens.expiry_date,
                    updated_at: new Date()
                };
                if (tokens.refresh_token) {
                    patch.refresh_token = tokens.refresh_token;
                }
                const { error: upErr } = await supabase
                    .from('integrations_google')
                    .update(patch)
                    .eq('company_id', companyId);
                if (upErr) {
                    console.error(`❌ [DRIVE] Falha ao persistir refresh token para ${companyId}:`, upErr.message);
                }
            } catch (tokenErr) {
                console.error(`❌ [DRIVE] Exceção ao renovar token para ${companyId}:`, tokenErr.message);
            }
        });

        return google.drive({ version: 'v3', auth: oauth2Client });

    } catch (e) {
        console.error(`❌ [DRIVE] Erro ao autenticar Drive para empresa ${companyId}:`, e.message);
        return null;
    }
};
