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
        // 1. Mapeamentos LID <-> PN nativos
        if (lidPnMappings && lidPnMappings.length > 0) {
            const lidBatch = lidPnMappings
                .filter(m => m.lid && m.pn)
                .map(m => ({
                    lid_jid: normalizeJid(m.lid),
                    phone_jid: normalizeJid(m.pn),
                    company_id: companyId
                }))
                .filter(m => m.lid_jid && m.phone_jid && m.lid_jid !== m.phone_jid);

            if (lidBatch.length > 0) {
                await supabase
                    .from('identity_map')
                    .upsert(lidBatch, { onConflict: 'lid_jid, company_id' })
                    .then(() => {})
                    .catch(e => console.error(`❌ [HISTORY LID] Falha bulk upsert:`, e.message));
            }
        }

        // 2. Mapeamentos LID <-> PN embutidos em contacts (sem gravar em `contacts`)
        if (contacts && contacts.length > 0) {
            const lidBatch = [];
            for (const c of contacts) {
                if (!c?.id || !c?.lid) continue;
                const idNorm = normalizeJid(c.id);
                const lidNorm = normalizeJid(c.lid);
                if (!idNorm || !lidNorm || idNorm === lidNorm) continue;

                const finalLid = idNorm.includes('@lid') ? idNorm : lidNorm;
                const finalPn = idNorm.includes('@lid') ? lidNorm : idNorm;
                if (finalPn.includes('@s.whatsapp.net')) {
                    lidBatch.push({ lid_jid: finalLid, phone_jid: finalPn, company_id: companyId });
                }
            }
            if (lidBatch.length > 0) {
                await supabase
                    .from('identity_map')
                    .upsert(lidBatch, { onConflict: 'lid_jid, company_id' })
                    .then(() => {})
                    .catch(() => {});
            }
        }

        // 3. Etiquetas (WhatsApp Business)
        if (labels && labels.length > 0) {
            const labelBatch = labels.map(lbl => ({
                company_id: companyId,
                label_id: lbl.id,
                name: lbl.name,
                color: lbl.color,
                updated_at: new Date()
            }));
            await supabase
                .from('wa_labels')
                .upsert(labelBatch, { onConflict: 'company_id, label_id' })
                .then(() => {})
                .catch(() => {});
        }
    } catch (e) {
        console.error('❌ [HISTORY] Erro no processamento enxuto de metadados:', e.message);
    } finally {
        await updateSyncStatus(sessionId, 'completed', 100).catch(() => {});
    }
};
