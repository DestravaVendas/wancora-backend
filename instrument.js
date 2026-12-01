
// Import with `import "./instrument.js"` at the top of server.js
import * as Sentry from "@sentry/node";
import { nodeProfilingIntegration } from "@sentry/profiling-node";

// Inicializa Sentry apenas se a DSN estiver definida no .env
if (process.env.SENTRY_DSN) {
    const defaultSampleRate = process.env.NODE_ENV === 'production' ? 0.1 : 1.0;
    const sampleRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? defaultSampleRate);
    Sentry.init({
        dsn: process.env.SENTRY_DSN,
        integrations: [
            nodeProfilingIntegration(),
        ],
        // Performance Monitoring (10% em produção para evitar overhead de CPU/RAM)
        tracesSampleRate: Number.isFinite(sampleRate) ? sampleRate : defaultSampleRate,
        profilesSampleRate: process.env.NODE_ENV === 'production' ? 0.05 : 0.5,
    });
    console.log("🛡️ [SENTRY] Monitoramento ativado.");
} else {
    console.log("ℹ️ [SENTRY] DSN não encontrada. Monitoramento desativado.");
}
