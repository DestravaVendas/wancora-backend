import { updateSyncStatus } from '../crm/sync.js';
import { normalizeJid } from '../../utils/wppParsers.js';
import { handlePresenceUpdate, handleContactsLidOnly, handleContactUpdateIfExists } from './handlers/contactHandler.js';
import { handleReceiptUpdate, handleMessageUpdate, handleReaction } from './handlers/messageHandler.js';
import { handleHistorySync, resetHistoryState } from './handlers/historyHandler.js'; // Import atualizado
import { handleGroupsUpsert } from './handlers/groupHandler.js'; // [NOVO] Handler de Comunidades
import { enqueueMessage, drainSessionQueue } from './messageQueue.js';
import { leadTracker } from '../tracking/leadTracker.js';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});
export const setupListeners = ({ sock, sessionId, companyId }) => {
    
    // [CRÍTICO] Reset de Estado de Histórico
    // Garante que uma reconexão não use cache de chunks processados anteriormente
    resetHistoryState(sessionId);
    
    let historyChunkCounter = 0;

    // ==========================================================================
    // SERIALIZAÇÃO DE CHUNKS: Fila de Promises para garantir que apenas 1 chunk
    // seja processado por vez. Sem isso, chunks concorrentes podem gerar race
    // conditions onde a Fase 3 de um chunk começa antes da Fase 2 de outro,
    // violando a Barreira de Sincronização definida no Manual §11.1.
    // ==========================================================================
    let historyProcessingChain = Promise.resolve();

    // 1. CONEXÃO
    sock.ev.on('connection.update', async (update) => {
        const { connection } = update;
        if (connection === 'open') {
            console.log(`⚡ [LISTENER] Conexão aberta (modo Realtime Puro — sem sync de histórico).`);
        }
        if (connection === 'close') {
            // 🧹 CLEANUP: Drena a fila isolada desta sessão ao desconectar.
            // Evita que tasks orfãs de uma instância destruída consumam memória/workers.
            drainSessionQueue(sessionId);
            console.log(`🧹 [LISTENER] Fila da sessão ${sessionId} drenada.`);
        }
    });

    // 2. PRESENÇA & CONTATOS (SEM IMPORTAR AGENDA VELHA — APENAS LID MAP E UPDATES DE CONTATOS EXISTENTES)
    sock.ev.on('presence.update', (update) => handlePresenceUpdate(update, companyId));
    
    sock.ev.on('contacts.upsert', async (contacts) => {
        // Extrai exclusivamente mapeamentos LID <-> PN para identity_map sem poluir o inbox com agenda antiga
        handleContactsLidOnly(contacts, companyId);
    });
    
    sock.ev.on('contacts.update', async (updates) => {
        // Atualiza foto/nome apenas para contatos que já existem no CRM
        handleContactUpdateIfExists(updates, companyId);
    });

    // 3. MENSAGENS (REALTIME PURO — APENAS NOVAS MENSAGENS 'notify')
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // Descarta 100% de eventos 'append' (sincronização/histórico do celular)
        if (type !== 'notify') return;

        for (const msg of messages) {
            enqueueMessage(msg, sock, companyId, sessionId, true);
        }
    });

    sock.ev.on('messages.update', (updates) => handleMessageUpdate(updates, companyId));
    sock.ev.on('message-receipt.update', (events) => handleReceiptUpdate(events, companyId));
    sock.ev.on('messages.reaction', (reactions) => handleReaction(reactions, sock, companyId));

    // 4. GRUPOS E COMUNIDADES [NOVO]
    // Responsável por captar hierarquias quando o motor puxa dados da Meta
    sock.ev.on('groups.upsert', (groups) => handleGroupsUpsert(groups, companyId));
    sock.ev.on('groups.update', (groups) => handleGroupsUpsert(groups, companyId));

    // 5. HISTÓRICO (SYNC) — Barreira de Sincronização de 3 Fases
    //
    // CRÍTICO: O handler é enfileirado em vez de chamado diretamente.
    // O Baileys dispara o evento 'messaging-history.set' múltiplas vezes
    // (um por lote de dados do WhatsApp) de forma rápida e não-bloqueante.
    //
    // A cadeia de Promises (historyProcessingChain) garante que cada chunk
    // seja processado de forma SEQUENCIAL: o Chunk N+1 só começa quando o
    // Chunk N completar TODAS as 3 fases (LID → Contacts → Messages).
    //
    // Falhas individuais de um chunk são capturadas no .catch() local e não
    // quebram a fila — o próximo chunk ainda será processado.
    sock.ev.on('messaging-history.set', (data) => {
        historyChunkCounter++;
        const currentChunk = historyChunkCounter; // captura por closure para log correto
        
        historyProcessingChain = historyProcessingChain.then(() =>
            handleHistorySync(data, sock, sessionId, companyId, currentChunk)
        ).catch(err => {
            console.error(`❌ [LISTENER] Falha no chunk ${currentChunk} da fila de histórico:`, err.message);
        });
    });

    // 5.1 NOVOS EVENTOS NATIVOS DO BAILEYS v7 (LID Mapping em tempo real & History Status)
    sock.ev.on('lid-mapping.update', async (mapping) => {
        if (!mapping?.lid || !mapping?.pn) return;
        const lidJid = normalizeJid(mapping.lid);
        const phoneJid = normalizeJid(mapping.pn);
        if (!lidJid || !phoneJid || lidJid === phoneJid) return;
        try {
            // Atualiza imediatamente no LeadTracker O(1) em RAM para resolução instantânea de @lid
            leadTracker.upsertLeadContext(companyId, {
                lid: lidJid,
                jid: phoneJid,
                phone: phoneJid.split('@')[0].replace(/\D/g, ''),
                session_id: sessionId
            });
            await supabase.from('identity_map').upsert({
                lid_jid: lidJid,
                phone_jid: phoneJid,
                company_id: companyId
            }, { onConflict: 'lid_jid, company_id' });
            console.log(`[INFO] [BAILEYS v7] lid-mapping.update persistido: ${lidJid} -> ${phoneJid}`);
        } catch (e) {
            console.warn(`[WARN] [BAILEYS v7] Falha ao salvar lid-mapping.update: ${e.message}`);
        }
    });

    sock.ev.on('messaging-history.status', async ({ status }) => {
        if (status === 'complete') {
            await updateSyncStatus(sessionId, 'completed', 100).catch(() => {});
        }
    });

    // 6. ETIQUETAS (LABELS) DO WHATSAPP BUSINESS
    sock.ev.on('labels.edit', async (label) => {
        console.log(`🏷️ [LISTENER] Evento de etiqueta recebido:`, label);
        try {
            if (label.deleted) {
                await supabase.from('wa_labels').delete().eq('company_id', companyId).eq('label_id', label.id);
            } else {
                await supabase.from('wa_labels').upsert({
                    company_id: companyId,
                    label_id: label.id,
                    name: label.name,
                    color: label.color,
                    updated_at: new Date()
                }, { onConflict: 'company_id, label_id' });
            }
        } catch (e) {
            console.error("❌ Erro ao atualizar etiqueta:", e.message);
        }
    });

    sock.ev.on('labels.association', async ({ type, association }) => {
        // Baileys v6/v7: type é 'add' | 'remove'; association.type é 'label_jid' (chat) ou 'label_message'
        console.log(`🏷️ [LISTENER] Associação de etiqueta:`, type, association);
        const isChatAssociation = association?.type === 'label_jid' || association?.type === 'chat' || (!association?.messageId && !!association?.chatId);
        if (isChatAssociation && association?.chatId && association?.labelId) {
             try {
                 const chatJid = normalizeJid(association.chatId);
                 const { data } = await supabase.from('contacts').select('wa_labels').eq('jid', chatJid).eq('company_id', companyId).maybeSingle();
                 let labels = Array.isArray(data?.wa_labels) ? [...data.wa_labels] : [];
                 
                 const action = type === 'remove' ? 'remove' : 'add';
                 let changed = false;

                 if (action === 'add' && !labels.includes(association.labelId)) {
                     labels.push(association.labelId);
                     changed = true;
                 } else if (action === 'remove' && labels.includes(association.labelId)) {
                     labels = labels.filter(id => id !== association.labelId);
                     changed = true;
                 }

                 if (changed) {
                     await supabase.from('contacts').update({ wa_labels: labels }).eq('jid', chatJid).eq('company_id', companyId);
                 }
             } catch (e) {
                 console.error("❌ Erro ao salvar associação de etiqueta:", e);
             }
        }
    });
};
