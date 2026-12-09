
import { createClient } from "@supabase/supabase-js";

// Cliente Service Role para garantir escrita irrestrita nos logs
// Usa as variáveis de ambiente carregadas no server.js
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const SENSITIVE_KEY_RX = /(pass(word)?|token|secret|api[-_]?key|authorization|cookie|private[-_]?key|credential|jwt|bearer)/i;

const redactSecretString = (str) => {
    const masked = String(str)
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
        .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GEMINI_KEY]');
    return masked.length > 5000 ? masked.substring(0, 5000) + '...[TRUNCATED]' : masked;
};

// Sanitização robusta contra referências circulares e vazamento de segredos
const safeSanitize = (obj, seen = new WeakSet()) => {
    if (typeof obj === 'string') return redactSecretString(obj);
    if (!obj || typeof obj !== 'object') return obj;
    
    if (seen.has(obj)) return '[Circular Reference]';
    seen.add(obj);

    if (obj instanceof Error) {
        return {
            name: obj.name,
            message: redactSecretString(obj.message || ''),
            stack: typeof obj.stack === 'string' ? redactSecretString(obj.stack).substring(0, 3000) : undefined
        };
    }

    if (Array.isArray(obj)) {
        return obj.slice(0, 50).map(item => safeSanitize(item, seen));
    }

    const cleanObj = {};
    for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            if (SENSITIVE_KEY_RX.test(key)) {
                cleanObj[key] = '[REDACTED]';
                continue;
            }
            const value = obj[key];
            if (typeof value === 'string') {
                cleanObj[key] = redactSecretString(value);
            } else {
                cleanObj[key] = safeSanitize(value, seen);
            }
        }
    }
    return cleanObj;
};

// Rate-limit para falhas de escrita do próprio Logger (evita flood de FATAL LOGGER FAIL quando Supabase oscila)
let lastLoggerFailWrite = 0;

// Mapeia severidade estendida (critical/emergent) para o enum aceito pela tabela system_logs
const toDbLevel = (level) => {
    const l = String(level || 'info').toLowerCase();
    if (l === 'critical' || l === 'emergent' || l === 'fatal') return 'fatal';
    if (l === 'error' || l === 'warn' || l === 'info') return l;
    return 'info';
};

// Objeto de Log Centralizado
const LoggerInstance = {
    /**
     * Grava um log no banco de dados e emite severidade estruturada no stdout/stderr.
     */
    log: async (level, source, message, metadata = {}, companyId = null) => {
        const displayLevel = String(level || 'info').toUpperCase();
        const dbLevel = toDbLevel(level);

        // Emite no stdout/stderr com severidade correta para classificação no Render
        if (
            process.env.NODE_ENV !== 'production' ||
            ['WARN', 'ERROR', 'FATAL', 'CRITICAL', 'EMERGENT'].includes(displayLevel)
        ) {
            const timestamp = new Date().toISOString();
            const consoleMsg = `[${timestamp}] [${displayLevel}] [${source}] ${message}`;
            if (['ERROR', 'FATAL', 'CRITICAL', 'EMERGENT'].includes(displayLevel)) {
                process.stderr.write(`${consoleMsg}\n`);
            } else if (displayLevel === 'WARN') {
                process.stderr.write(`${consoleMsg}\n`);
            } else {
                process.stdout.write(`${consoleMsg}\n`);
            }
        }

        try {
            // Prepara payload seguro
            const safeMetadata = safeSanitize(metadata);

            // Gravação com await para evitar UnhandledPromiseRejection no Node 22
            const safeMsg = redactSecretString(String(message ?? '')).substring(0, 1000);
            const { error } = await supabase.from('system_logs').insert({
                level: dbLevel,
                source,
                message: safeMsg,
                metadata: safeMetadata,
                company_id: companyId,
                created_at: new Date()
            });

            if (error) {
                const now = Date.now();
                if (now - lastLoggerFailWrite > 30000) {
                    lastLoggerFailWrite = now;
                    process.stderr.write(`[WARN] [LOGGER] Falha transitória ao persistir log no Supabase: ${error.message}\n`);
                }
            }
        } catch (e) {
            const now = Date.now();
            if (now - lastLoggerFailWrite > 30000) {
                lastLoggerFailWrite = now;
                process.stderr.write(`[WARN] [LOGGER] Exceção transitória ao persistir log no Supabase: ${e?.message || e}\n`);
            }
        }
    },

    info: (source, message, meta, companyId) => LoggerInstance.log('info', source, message, meta, companyId),
    warn: (source, message, meta, companyId) => LoggerInstance.log('warn', source, message, meta, companyId),
    error: (source, message, meta, companyId) => LoggerInstance.log('error', source, message, meta, companyId),
    critical: (source, message, meta, companyId) => LoggerInstance.log('critical', source, message, meta, companyId),
    emergent: (source, message, meta, companyId) => LoggerInstance.log('emergent', source, message, meta, companyId),
    fatal: (source, message, meta, companyId) => LoggerInstance.log('fatal', source, message, meta, companyId),

    /**
     * Intercepta console.error e console.warn para gravar no Supabase.
     */
    initConsoleHijack: () => {
        const originalConsoleError = console.error;
        const originalConsoleWarn = console.warn;

        // Symbol único por processo — imune a colisões de string e a falsas triagens
        // globalThis garante escopo único mesmo com múltiplos módulos ESM no mesmo runtime
        const LOGGING_LOCK = Symbol.for('wancora.logger.isLogging');

        const safeArgToString = (a) => {
            if (a === null) return 'null';
            if (a === undefined) return 'undefined';
            if (typeof a === 'object') {
                if (typeof a.message === 'string') return a.message;
                try { return JSON.stringify(safeSanitize(a)); } catch { return '[Unserializable Object]'; }
            }
            return String(a);
        };

        console.error = (...args) => {
            // Mutex de recursão: se já estamos dentro do Logger, não entrar de novo
            if (globalThis[LOGGING_LOCK]) return originalConsoleError.apply(console, args);

            originalConsoleError.apply(console, args);
            const msg = args.map(safeArgToString).join(' ');

            // Blocklist secundária: erros transitórios/infra que NÃO devem gerar loop de escrita no Supabase
            if (
                msg.includes('rate limit') ||
                msg.includes('socket disconnect') ||
                msg.includes('Falha ao escrever log') ||
                msg.includes('Falha transitória ao persistir log') ||
                msg.includes('system_logs') ||
                msg.includes('violates check constraint') ||
                msg.includes('fetch failed') ||
                msg.includes('ECONNREFUSED') ||
                msg.includes('ETIMEDOUT') ||
                msg.includes('Bad MAC')
            ) return;

            globalThis[LOGGING_LOCK] = true;
            LoggerInstance.error('backend', 'Captured Console Error', { raw: msg, args })
                .finally(() => { globalThis[LOGGING_LOCK] = false; });
        };

        console.warn = (...args) => {
            // Mutex de recursão para warn
            if (globalThis[LOGGING_LOCK]) return originalConsoleWarn.apply(console, args);

            originalConsoleWarn.apply(console, args);
            const msg = args.map(a => String(a)).join(' ');

            if (
                msg.includes('ExperimentalWarning') ||
                msg.includes('Falha ao escrever log')
            ) return;

            globalThis[LOGGING_LOCK] = true;
            LoggerInstance.warn('backend', 'Captured Console Warn', { raw: msg })
                .finally(() => { globalThis[LOGGING_LOCK] = false; });
        };
    }
};

export const Logger = LoggerInstance;
