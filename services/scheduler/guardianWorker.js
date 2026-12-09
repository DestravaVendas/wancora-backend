import { createClient } from "@supabase/supabase-js";
import { Logger } from "../../utils/logger.js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const GITHUB_API_URL = "https://api.github.com/repos/WhiskeySockets/Baileys/releases/latest";
// Usando a API v1beta de models do Google, se GEMINI_API_KEY existir
const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta/models";

let guardianInterval = null;

const checkBaileys = async () => {
    try {
        const response = await fetch(GITHUB_API_URL, {
            headers: { "User-Agent": "Wancora-Guardian" },
            signal: AbortSignal.timeout(10000)
        });
        
        if (!response.ok) return;

        const data = await response.json();
        const latestVersion = data.tag_name;
        
        if (latestVersion) {
            await insertAlert(
                'github',
                'info',
                `Baileys Release: ${latestVersion}`,
                `Nova versão do Baileys detectada no repositório oficial: ${latestVersion}. Consulte o changelog antes de atualizar.`
            );
        }
    } catch (e) {
        Logger.error('guardian', 'Erro ao verificar Baileys GitHub', e);
    }
};

const checkGemini = async () => {
    const geminiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
    if (!geminiKey) return;
    try {
        // Envia chave via header (nunca na query string para evitar vazamento em proxies/logs)
        const response = await fetch(GEMINI_API_URL, {
            headers: { 'x-goog-api-key': geminiKey },
            signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) return;

        const data = await response.json();
        
        if (data.models) {
            const models = data.models;
            const flashModel = models.find(m => m.name === 'models/gemini-3.6-flash');
            if (flashModel && flashModel.name) {
                 await insertAlert(
                    'google',
                    'info',
                    `Gemini API Status`,
                    `Monitorando modelo: ${flashModel.name}. Status OK.`
                 );
            }
        }
    } catch (e) {
        Logger.error('guardian', 'Erro ao verificar Gemini', e);
    }
};

const insertAlert = async (source, level, title, description) => {
    try {
        // Evita duplicar alertas iguais não resolvidos
        const { data: existing } = await supabase
            .from('system_alerts')
            .select('id')
            .eq('source', source)
            .eq('title', title)
            .eq('is_resolved', false)
            .limit(1)
            .maybeSingle();

        if (existing) return; // Já existe

        await supabase.from('system_alerts').insert([{
            source, level, title, description, is_resolved: false
        }]);
    } catch (e) {
        // Ignora erros de insert silenciosamente para não travar
    }
};

export const startGuardianWorker = () => {
    if (guardianInterval) return;
    
    Logger.info('guardian', '🛡️ Iniciando Wancora Guardian Worker...');
    
    // Executa imediatamente na inicialização
    checkBaileys();
    checkGemini();

    // Roda a cada 12 horas (1000 * 60 * 60 * 12)
    guardianInterval = setInterval(() => {
        checkBaileys();
        checkGemini();
    }, 1000 * 60 * 60 * 12);
    if (typeof guardianInterval.unref === 'function') guardianInterval.unref();
};

export const stopGuardianWorker = () => {
    if (guardianInterval) {
        clearInterval(guardianInterval);
        guardianInterval = null;
    }
};
