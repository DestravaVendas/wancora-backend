import { updateSyncStatus, normalizeJid } from '../../crm/sync.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});
const processedHistoryChunks = new Set();

export const resetHistoryState = (sessionId) => {
    for (const key of processedHistoryChunks) {
        if (key.startsWith(sessionId)) {
            processedHistoryChunks.delete(key);
        }
    }
};

/**
 * MODO REALTIME PURO (Sem Download de Histórico de Conversas/Mensagens Antigas):
 * - Com `syncFullHistory: false` e `shouldSyncHistoryMessage: () => false`, o Baileys v7
 *   não baixa mais histórico antigo.
 * - Caso algum chunk residual chegue, este handler extrai EXCLUSIVAMENTE:
 *   1) Mapeamentos LID <-> PN para `identity_map` (essencial para grupos/comunidades)
 *   2) Etiquetas (`wa_labels`) do WhatsApp Business
 * - ZERO importação de contatos antigos (fim do Silent Sync e do flood no inbox)
 * - ZERO loop de fotos em background (`fetchProfilePicsInBackground` removido)
 * - ZERO importação de mensagens históricas
 */
export const handleHistorySync = async ({ contacts, lidPnMappings, labels }, _sock, sessionId, companyId, chunkCounter) => {
    const chunkKey = `${sessionId}-chunk-${chunkCounter}`;
    if (processedHistoryChunks.has(chunkKey)) return;
    processedHistoryChunks.add(chunkKey);

    try {
        // 1. Mapeamentos LID <-> PN nativos (deduplicados por lid_jid para evitar erro 21000 no Postgres)
        if (lidPnMappings && lidPnMappings.length > 0) {
            const lidMap = new Map();
            for (const m of lidPnMappings) {
                if (!m?.lid || !m?.pn) continue;
                const lidJid = normalizeJid(m.lid);
                const phoneJid = normalizeJid(m.pn);
                if (lidJid && phoneJid && lidJid !== phoneJid) {
                    lidMap.set(lidJid, { lid_jid: lidJid, phone_jid: phoneJid, company_id: companyId });
                }
            }

            const lidBatch = Array.from(lidMap.values());
            if (lidBatch.length > 0) {
                const { error } = await supabase
                    .from('identity_map')
                    .upsert(lidBatch, { onConflict: 'lid_jid, company_id' });
                if (error) console.error(`❌ [HISTORY LID] Falha bulk upsert:`, error.message);
            }
        }

        // 2. Mapeamentos LID <-> PN embutidos em contacts (sem gravar em `contacts`)
        if (contacts && contacts.length > 0) {
            const lidMap = new Map();
            for (const c of contacts) {
                if (!c?.id || !c?.lid) continue;
                const idNorm = normalizeJid(c.id);
                const lidNorm = normalizeJid(c.lid);
                if (!idNorm || !lidNorm || idNorm === lidNorm) continue;

                const finalLid = idNorm.includes('@lid') ? idNorm : lidNorm;
                const finalPn = idNorm.includes('@lid') ? lidNorm : idNorm;
                if (finalPn.includes('@s.whatsapp.net')) {
                    lidMap.set(finalLid, { lid_jid: finalLid, phone_jid: finalPn, company_id: companyId });
                }
            }
            const lidBatch = Array.from(lidMap.values());
            if (lidBatch.length > 0) {
                const { error } = await supabase
                    .from('identity_map')
                    .upsert(lidBatch, { onConflict: 'lid_jid, company_id' });
                if (error) console.warn(`⚠️ [HISTORY CONTACTS LID] Falha bulk upsert:`, error.message);
            }
        }

        // 3. Etiquetas (WhatsApp Business)
        if (labels && labels.length > 0) {
            const labelMap = new Map();
            for (const lbl of labels) {
                if (!lbl?.id) continue;
                labelMap.set(lbl.id, {
                    company_id: companyId,
                    label_id: lbl.id,
                    name: lbl.name,
                    color: lbl.color,
                    updated_at: new Date()
                });
            }
            const labelBatch = Array.from(labelMap.values());
            if (labelBatch.length > 0) {
                const { error } = await supabase
                    .from('wa_labels')
                    .upsert(labelBatch, { onConflict: 'company_id, label_id' });
                if (error) console.warn(`⚠️ [HISTORY LABELS] Falha bulk upsert:`, error.message);
            }
        }
    } catch (e) {
        console.error('❌ [HISTORY] Erro no processamento enxuto de metadados:', e.message);
    }
};
