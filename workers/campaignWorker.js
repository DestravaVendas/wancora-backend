
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { createClient } from "@supabase/supabase-js";
import { sendMessage } from '../services/baileys/sender.js';
import { getSessionId } from '../controllers/whatsappController.js';
import { updateCampaignStats } from '../services/crm/sync.js';
import { aiStateStore } from '../services/ai/aiStateStore.js';
import { delay } from '@whiskeysockets/baileys';
import spintax from 'spintax';

// Conexão Redis para o Worker (suporte rediss:// TLS)
const redisUrl = process.env.REDIS_URL;
const redisOpts = { maxRetriesPerRequest: null };
if (redisUrl && redisUrl.startsWith('rediss://')) {
    redisOpts.tls = { rejectUnauthorized: false };
}
const connection = new IORedis(redisUrl, redisOpts);

// Cliente Supabase Service Role
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// Helper para Spintax
const parseSpintax = (text) => {
    if(!text) return "";
    return spintax.unspin(text);
};

// O Worker processa os jobs da fila 'campaign-sender'
const worker = new Worker('campaign-sender', async (job) => {
    const {
        campaignId,
        campaignName,
        companyId,
        leadId,
        phone,
        leadName,
        messageTemplate,
        enableAiFollowup: jobAiFollowup,
        followupAgentId: jobAgentId,
        aiWindowDays: jobWindowDays
    } = job.data;

    try {
        console.log(`📤 [WORKER] Processando envio para ${phone} (Job: ${job.id})`);

        // 1. Obter Dados da Campanha (Modo de Execução, Warmup e Follow-up IA)
        const { data: campaign } = await supabase
            .from('campaigns')
            .select('execution_mode, warmup_config, enable_ai_followup, followup_agent_id, ai_window_days')
            .eq('id', campaignId)
            .single();

        const isWarmup = campaign?.execution_mode === 'warmup';
        const warmup = campaign?.warmup_config || {};
        const enableAiFollowup = Boolean(campaign?.enable_ai_followup ?? jobAiFollowup ?? false);
        const followupAgentId = campaign?.followup_agent_id || jobAgentId || null;
        const aiWindowDays = Math.max(1, Math.min(Number(campaign?.ai_window_days ?? jobWindowDays ?? 7), 90));

        // 2. Obter Sessão Ativa
        const sessionId = await getSessionId(companyId);
        if (!sessionId) throw new Error("Sem conexão WhatsApp ativa para esta empresa.");

        // 3. Processar Spintax e Variáveis
        let finalMessage = parseSpintax(messageTemplate);
        
        // Variáveis Dinâmicas
        const firstName = leadName ? leadName.split(' ')[0] : 'Cliente';
        finalMessage = finalMessage.replace(/{{name}}/g, firstName);
        finalMessage = finalMessage.replace(/{{nome}}/g, firstName);
        finalMessage = finalMessage.replace(/{{phone}}/g, phone);

        // 4. Delay de Segurança (Anti-Ban Humanizado)
        // Se for Warmup, os delays são muito maiores (simulando comportamento humano lento)
        let minWait = isWarmup ? (warmup.min_delay || 60) : 15;
        let maxWait = isWarmup ? (warmup.max_delay || 180) : 45;

        const waitTime = Math.floor(Math.random() * (maxWait * 1000 - minWait * 1000 + 1) + minWait * 1000);
        console.log(`⏳ [WORKER] Modo: ${campaign?.execution_mode || 'standard'}. Aguardando ${waitTime/1000}s para humanização...`);
        await delay(waitTime);

        // 5. Enviar Mensagem (origin: 'campaign' -> anti-eco automático, NÃO pausa IA)
        await sendMessage({
            sessionId,
            companyId,
            to: phone,
            type: 'text',
            content: finalMessage,
            origin: 'campaign',
            timingConfig: {
                min_delay_seconds: isWarmup ? 5 : 2,
                max_delay_seconds: isWarmup ? 15 : 5
            }
        });

        // 5.1 🧠 [BROADCAST + IA] Se a campanha habilitou follow-up por IA:
        // Concede passe O(1) no Redis/DB, remove pausa antiga e injeta a oferta na memória de turnos
        if (enableAiFollowup) {
            await Promise.all([
                aiStateStore.authorizeLead(companyId, phone, {
                    source: 'campaign',
                    campaignId,
                    campaignName: campaignName || 'Campanha',
                    agentId: followupAgentId,
                    offerContext: finalMessage,
                    ttlSeconds: aiWindowDays * 86400
                }),
                aiStateStore.resumeAI(companyId, phone),
                aiStateStore.appendSessionTurn(companyId, phone, 'model', finalMessage)
            ]);
            console.log(`🎯 [WORKER] Passe IA emitido para ${phone} (Campanha: "${campaignName}" | Janela: ${aiWindowDays}d | Agente: ${followupAgentId || 'auto'})`);
        }

        // 5. Atualizar Status no Banco e Stats da Campanha
        await supabase.from('campaign_leads')
            .update({ status: 'sent', sent_at: new Date() })
            .eq('campaign_id', campaignId)
            .eq('lead_id', leadId);
            
        await updateCampaignStats(campaignId, 'sent');

        // 6. LOG NA TIMELINE DO LEAD (NOVO)
        await supabase.from('lead_activities').insert({
            company_id: companyId,
            lead_id: leadId,
            type: 'log',
            content: `📢 Campanha Enviada: "${campaignName || 'Disparo em Massa'}"`,
            created_at: new Date()
        });

        // 7. Verifica se restam leads pendentes para finalizar a campanha
        const { count: pendingCount } = await supabase
            .from('campaign_leads')
            .select('id', { count: 'exact', head: true })
            .eq('campaign_id', campaignId)
            .eq('status', 'pending');

        if (pendingCount === 0) {
            await supabase.from('campaigns')
                .update({ status: 'completed', updated_at: new Date() })
                .eq('id', campaignId)
                .eq('company_id', companyId);
            console.log(`🏁 [WORKER] Campanha ${campaignId} finalizada (status=completed).`);
        }

    } catch (error) {
        console.error(`❌ [WORKER] Falha para ${phone}:`, error.message);
        
        await supabase.from('campaign_leads')
            .update({ status: 'failed', error_log: error.message })
            .eq('campaign_id', campaignId)
            .eq('lead_id', leadId);
            
        await updateCampaignStats(campaignId, 'failed');

        const { count: pendingCount } = await supabase
            .from('campaign_leads')
            .select('id', { count: 'exact', head: true })
            .eq('campaign_id', campaignId)
            .eq('status', 'pending');

        if (pendingCount === 0) {
            await supabase.from('campaigns')
                .update({ status: 'completed', updated_at: new Date() })
                .eq('id', campaignId)
                .eq('company_id', companyId);
        }
            
        throw error;
    }

}, { 
    connection,
    concurrency: 1, // SERIAL: Processa 1 por vez para segurança máxima
    limiter: {
        max: 5, // Reduzido para 5 jobs
        duration: 10000 // a cada 10s (Limite Global)
    }
});

worker.on('failed', (job, err) => {
    console.error(`❌ [CAMPAIGN WORKER] Job ${job?.id} falhou:`, err?.message);
});

worker.on('error', (err) => {
    console.error('❌ [CAMPAIGN WORKER] Erro interno do Worker:', err?.message);
});
