
import 'dotenv/config'; 
import { Logger } from './utils/logger.js'; // MOVIDO PARA O TOPO
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const pkg = require('./package.json'); // Versão dinâmica — nunca mais hardcode
import express from 'express';
import cors from 'cors';
import compression from 'compression'; 
import helmet from 'helmet'; 
import axios from 'axios'; 
import { createClient } from "@supabase/supabase-js";
import { startSession, shutdownAllSessions } from './services/baileys/connection.js';
import { startSentinel } from './services/scheduler/sentinel.js';
import './services/scheduler/aiQueue.js'; // INICIALIZA O WORKER BULLMQ DA IA
import { startAgendaWorker } from './workers/agendaWorker.js';
import { startRetentionWorker } from './workers/retentionWorker.js';
import { startRecoveryWatchdog } from './workers/recoveryWorker.js';
import { startNudgeWorker } from './workers/nudgeWorker.js';
import { startCadenceWorker } from './workers/cadenceWorker.js';
import { startRecurrenceWorker } from './workers/recurrenceWorker.js';
import { startSupervisorWorker } from './workers/supervisorWorker.js';
import { startOrchestratorWorker } from './workers/orchestratorWorker.js';
import { startDailyCampaignDigestWorker } from './workers/dailyCampaignDigestWorker.js';
import { startGuardianWorker } from './services/scheduler/guardianWorker.js'; // NOVO: Wancora Guardian
import { errorHandler } from './middleware/errorHandler.js'; // NOVO: Middleware
import { apiLimiter as redisApiLimiter } from './middleware/limiter.js'; // [SECURITY PATCH] Redis Rate Limiter

// --- CONSOLE HIJACKING (Interceptador Global de Logs) ---
Logger.initConsoleHijack();
// --------------------------------------------------------

// Rotas Modulares
import sessionRoutes from './routes/session.routes.js';
import messageRoutes from './routes/message.routes.js';
import automationRoutes from './routes/automation.routes.js';
import managementRoutes from './routes/management.routes.js';
import cloudRoutes from './routes/cloud.routes.js';
import flowRoutes from './routes/flow.routes.js';
import './services/flow/advancedNodeExecutors.js'; 

// --- GESTÃO DE ERROS FATAIS (CRASH PREVENTION) ---
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
    Logger.fatal('backend', 'Uncaught Exception detectada!', { 
        error: err.message, 
        stack: err.stack 
    });
    // Dá 1s para o log ser gravado antes de crashar
    setTimeout(() => process.exit(1), 1000);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection:', reason);
    Logger.error('backend', 'Unhandled Rejection detectada!', { 
        reason: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : null
    });
});

// --- GRACEFUL SHUTDOWN (Zero-Conflict Deploy) ---
let isShuttingDown = false;
const handleShutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\n🛑 [${signal}] Recebido. Iniciando encerramento limpo...`);
    try {
        await shutdownAllSessions();
    } catch (err) {
        console.error('⚠️ [SHUTDOWN] Erro ao encerrar sessões Baileys:', err?.message || err);
    } finally {
        setTimeout(() => {
            console.log('👋 Wancora Backend encerrado. Até logo!');
            process.exit(0);
        }, 1500).unref();
    }
};

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));


// PATCH: USER-AGENT SPOOFING
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
axios.defaults.headers.common['User-Agent'] = userAgent;

axios.interceptors.request.use(config => {
    config.headers['User-Agent'] = userAgent;
    return config;
});

// GESTÃO DE ROLES (Microservices)
const role = process.env.SERVER_ROLE || 'monolith';

// WORKERS DE CAMPANHA
if (process.env.REDIS_URL && (role === 'monolith' || role === 'worker')) {
    import('./workers/campaignWorker.js').catch(err => 
        Logger.error('worker', 'Falha ao carregar Campaign Worker', { error: err.message })
    );
}

const app = express();
app.set('trust proxy', 1); // [FIX] Ensina o Express a confiar no Load Balancer Cloud do Render
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

// --- MIDDLEWARES & SEGURANÇA ---
app.use(helmet({
    // Mantém as diretivas básicas restritas, bloqueando injeções
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            connectSrc: ["'self'", process.env.SUPABASE_URL || "*"],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", "data:", "https:"]
        }
    },
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// Configuração do CORS Restrito (Comparação Exata)
const allowedOrigins = [
    process.env.FRONTEND_URL || 'https://wancora-crm.netlify.app',
    ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:3000', 'http://127.0.0.1:3000'] : [])
].map(o => o.replace(/\/$/, ''));

app.use(cors({
    origin: (origin, callback) => {
        // Permite requisições sem origem (como aplicativos mobile, curl ou conexões locais do servidor)
        if (!origin) return callback(null, true);
        const normalizedOrigin = origin.replace(/\/$/, '');
        if (allowedOrigins.includes(normalizedOrigin)) {
            return callback(null, true);
        }
        const corsErr = new Error('Bloqueado por política de CORS: Origem não permitida.');
        corsErr.statusCode = 403;
        return callback(corsErr);
    },
    credentials: true
}));

app.use(compression()); 
app.use(express.json({ limit: '2mb' })); // Proteção contra DoS reduzindo o limite do payload JSON para 2MB
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// --- RATE LIMIT GLOBAL (SECURITY PATCH: REDIS EXPOSITION PROGRESSIVE) ---
app.use('/api', redisApiLimiter);

// Health Check de Infraestrutura (Render/AWS) e API (Monitoramento do Frontend / SystemHealth)
app.get('/', (req, res) => {
    res.status(200).send({ status: 'online', uptime: process.uptime(), service: 'Wancora Backend' });
});

app.get('/health', (req, res) => {
    res.status(200).json({ status: 'online', timestamp: new Date().toISOString() });
});

app.get('/api/v1/health', (req, res) => {
    const mem = process.memoryUsage();
    res.status(200).json({ 
        status: 'online', 
        timestamp: new Date().toISOString(),
        service: 'Wancora API',
        version: pkg.version, // Lido dinamicamente do package.json
        uptimeSeconds: Math.floor(process.uptime()),
        memoryMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024)
    });
});

// Montagem das Rotas (Sempre montadas para compatibilidade, mas o tráfego 
// deve ser roteado pelo Proxy apenas para máquinas da Role "web" ou "monolith")
app.use('/api/v1/session', sessionRoutes);
app.use('/api/v1/message', messageRoutes);
app.use('/api/v1', automationRoutes); 
app.use('/api/v1/management', managementRoutes);
app.use('/api/v1/cloud', cloudRoutes);
app.use('/api/v1/flows', flowRoutes);

// Handler Global de Erros (Monitoramento nativo Wancora via Logger + Supabase)
app.use(errorHandler);

/**
 * 🔄 AUTO-RECONNECT
 */
const restoreSessions = async () => {
    // 🛡️ Aguarda 12s para garantir que o shutdownAllSessions do container antigo encerrou no Render
    // (evita erro 440 Conflict sem deixar o WhatsApp 1 minuto inteiro offline pós-deploy)
    console.log("⏳ [BOOT] Aguardando 12s para estabilização de containers pós-deploy...");
    await new Promise(r => setTimeout(r, 12000));

    Logger.info('backend', 'Booting system: Restoring sessions...');
    try {
        const { data: instances, error } = await supabase
            .from('instances')
            .select('session_id, company_id, status')
            .in('status', ['connected', 'connecting', 'disconnected']);

        if (error) throw error;

        if (instances && instances.length > 0) {
            const toRestore = [];

            for (const inst of instances) {
                if (inst.status === 'connected' || inst.status === 'connecting') {
                    toRestore.push(inst);
                    continue;
                }

                // Para sessões 'disconnected', só restaura se ainda houver credenciais registradas válidas
                // (se sofreu logout 401/403 ou desconexão manual, deleteSessionData já removeu o creds)
                const { data: credsRow } = await supabase
                    .from('baileys_auth_state')
                    .select('payload')
                    .eq('session_id', inst.session_id)
                    .eq('data_type', 'creds')
                    .maybeSingle();

                if (credsRow?.payload?.registered === true) {
                    console.log(`♻️ [BOOT] Sessão ${inst.session_id} estava 'disconnected' mas possui credenciais válidas. Restaurando...`);
                    toRestore.push(inst);
                }
            }

            for (const [index, instance] of toRestore.entries()) {
                setTimeout(() => {
                    startSession(instance.session_id, instance.company_id)
                        .then(() => Logger.info('baileys', `Sessão restaurada: ${instance.session_id}`, {}, instance.company_id))
                        .catch(err => Logger.error('baileys', `Falha ao restaurar sessão: ${instance.session_id}`, { error: err.message }, instance.company_id));
                }, index * 2500);
            }
        }
    } catch (e) {
        Logger.fatal('backend', 'Erro crítico ao restaurar sessões no boot', { error: e.message });
    }
};

const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Wancora Backend v${pkg.version} rodando na porta ${PORT} [ROLE: ${role.toUpperCase()}]`);
    
    // Pequeno delay para garantir que o health check do Render passe antes do boot pesado
    setTimeout(() => {
        if (role === 'monolith' || role === 'baileys') {
            restoreSessions();     
        }
        
        if (role === 'monolith' || role === 'worker') {
            startSentinel();       
            startAgendaWorker();   
            startRetentionWorker(); 
            startRecoveryWatchdog(); // 🛡️ Anti-Vácuo: detecta e recupera mensagens perdidas
            startNudgeWorker(); // 🔔 Reengajamento Inteligente (visualizou e ignorou / ritmo)
            startCadenceWorker(); // 📆 Cadências Multi-Dias (Dia 0, 2, 4, 6, 7...)
            startRecurrenceWorker(); // 🔁 Campanhas Recorrentes (mensal, semanal, intervalo, datas)
            startSupervisorWorker(); // 🤖 Relatórios de status via WhatsApp para o admin
            startGuardianWorker(); // 👁️ Wancora Guardian: Monitora Baileys e Gemini API
            startOrchestratorWorker(); // 🧠 IA Orquestradora & Supervisora de Campanhas
            startDailyCampaignDigestWorker(); // 📊 Relatório Diário de Fim de Dia & Limpeza Anti-Spam
        }
    }, 2000);
});

export default app;
