
import { upsertContact, upsertContactsBulk, normalizeJid } from '../../crm/sync.js';
import { createClient } from '@supabase/supabase-js';
import { aiStateStore } from '../../ai/aiStateStore.js';
import { identityResolver } from '../pipelines/identityPipeline.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});
const presenceDebounce = new Map();

/**
 * Processa atualizações de presença (Online/Visto por ultimo)
 */
export const handlePresenceUpdate = async (presenceUpdate, companyId) => {
    let id = presenceUpdate.id;
    const presences = presenceUpdate.presences;

    // --- LID RESOLVER PARA PRESENÇA (com cache Redis/RAM via identityResolver) ---
    if (id.includes('@lid')) {
        const resolved = await identityResolver.resolveIdentity(normalizeJid(id), companyId);
        if (resolved && !resolved.includes('@lid')) {
            id = resolved;
        } else {
            return;
        }
    }

    const jid = normalizeJid(id);

    const rawPresence = presences?.[presenceUpdate.id] || Object.values(presences || {})[0];
    if (rawPresence) {
        const lastKnown = rawPresence.lastKnownPresence;
        const isOnline = lastKnown === 'composing' || lastKnown === 'recording' || lastKnown === 'available';

        // 🛡️ [PISTA 1 — OBSERVADOR DE PRESENÇA]
        // Registra 'composing' / 'recording' no Redis via aiStateStore para a IA aguardar o cliente terminar
        aiStateStore.setClientPresence(companyId, jid, lastKnown).catch(() => {});
        if (presenceUpdate.id && presenceUpdate.id !== jid) {
            aiStateStore.setClientPresence(companyId, normalizeJid(presenceUpdate.id), lastKnown).catch(() => {});
        }
        
        // --- DEBOUNCE PARA EVITAR PISCAR (ONLINE/OFFLINE) ---
        // O WhatsApp as vezes manda 'unavailable' logo depois de 'available'.
        // Vamos segurar o 'unavailable' por 5 segundos. Se virar 'available' de novo, cancelamos.
        const debounceKey = `${companyId}:${jid}`;
        
        if (isOnline) {
            // Se ficou online, limpa qualquer timeout de offline pendente
            if (presenceDebounce.has(debounceKey)) {
                clearTimeout(presenceDebounce.get(debounceKey));
                presenceDebounce.delete(debounceKey);
            }
            
            // Atualiza imediatamente
            supabase.from('contacts')
                .update({ 
                    is_online: true, 
                    last_seen_at: new Date().toISOString() 
                })
                .eq('jid', jid) 
                .eq('company_id', companyId)
                .then(() => {});

        } else {
            // Se ficou offline (unavailable), agenda a atualização
            if (!presenceDebounce.has(debounceKey)) {
                const timeout = setTimeout(() => {
                    supabase.from('contacts')
                        .update({ 
                            is_online: false, 
                            last_seen_at: new Date().toISOString() 
                        })
                        .eq('jid', jid) 
                        .eq('company_id', companyId)
                        .then(() => presenceDebounce.delete(debounceKey));
                }, 5000); // 5 segundos de tolerância

                presenceDebounce.set(debounceKey, timeout);
            }
        }
    }
};

/**
 * Extrai apenas mapeamentos LID <-> PN de lotes contacts.upsert para identity_map,
 * sem importar a agenda antiga do celular para a tabela contacts (evita flood no inbox).
 */
export const handleContactsLidOnly = async (contacts, companyId) => {
    if (!contacts || contacts.length === 0) return;

    const lidMap = new Map();
    for (const c of contacts) {
        if (!c?.id || !c?.lid) continue;
        const idNorm = normalizeJid(c.id);
        const lidNorm = normalizeJid(c.lid);
        if (!idNorm || !lidNorm || idNorm === lidNorm) continue;

        let finalLid, finalPn;
        if (idNorm.includes('@lid')) {
            finalLid = idNorm;
            finalPn = lidNorm;
        } else {
            finalPn = idNorm;
            finalLid = lidNorm;
        }

        if (finalPn.includes('@s.whatsapp.net')) {
            lidMap.set(finalLid, {
                lid_jid: finalLid,
                phone_jid: finalPn,
                company_id: companyId
            });
        }
    }

    const lidBatch = Array.from(lidMap.values());
    if (lidBatch.length > 0) {
        const CHUNK = 500;
        for (let i = 0; i < lidBatch.length; i += CHUNK) {
            const { error } = await supabase
                .from('identity_map')
                .upsert(lidBatch.slice(i, i + CHUNK), { onConflict: 'lid_jid, company_id' });
            if (error) {
                console.warn(`⚠️ [CONTACT LID] Falha upsert chunk:`, error.message);
            }
        }
    }
};

/**
 * Atualiza foto ou push_name em contacts.update SOMENTE para contatos que já existem no CRM.
 * Nunca cria novos registros fantasmas vindos da agenda do celular.
 */
export const handleContactUpdateIfExists = async (updates, companyId) => {
    if (!updates || updates.length === 0) return;

    for (const update of updates) {
        if (!update?.id || (!update.imgUrl && !update.notify)) continue;
        const jid = normalizeJid(update.id);
        if (!jid || jid.includes('status@broadcast') || jid.includes('@newsletter')) continue;

        const patch = { updated_at: new Date() };
        if (update.imgUrl && typeof update.imgUrl === 'string' && update.imgUrl.startsWith('http')) {
            patch.profile_pic_url = update.imgUrl;
        }
        if (update.notify && typeof update.notify === 'string' && update.notify.trim().length > 0) {
            patch.push_name = update.notify.trim();
        }
        if (Object.keys(patch).length <= 1) continue;

        await supabase
            .from('contacts')
            .update(patch)
            .eq('jid', jid)
            .eq('company_id', companyId)
            .then(() => {})
            .catch(() => {});
    }
};

/**
 * Processa lista de contatos (Sync inicial da Agenda - Bulk Version)
 */
export const handleContactsUpsert = async (contacts, companyId) => {
    // Se for um ou dois, faz individual. Se for lote, faz bulk.
    if (!contacts || contacts.length === 0) return;

    if (contacts.length <= 5) {
        for (const c of contacts) {
            const jid = normalizeJid(c.id);
            if (!jid) continue;

            const bestName = c.name || c.notify || c.verifiedName;
            const isFromBook = !!c.name;

            // Salva sempre, mesmo sem nome, para garantir integridade do ID
            await upsertContact(jid, companyId, bestName, c.imgUrl || null, isFromBook, c.lid);
        }
    } else {
        // BULK PROCESSING PARA A LISTA COMPLETA
        const bulkPayload = [];
        
        for (const c of contacts) {
            const jid = normalizeJid(c.id);
            if (!jid) continue;

            const isFromBook = !!c.name;
            const bestName = c.name || c.notify || c.verifiedName;
            
            const purePhone = jid.includes('@lid') ? null : jid.split('@')[0].replace(/\D/g, ''); 
            
            const contactData = {
                jid: jid,
                ...(purePhone ? { phone: purePhone } : {}),
                company_id: companyId,
                updated_at: new Date()
            };

            if (isFromBook) contactData.name = bestName;
            else if (bestName) contactData.push_name = bestName;

            if (c.imgUrl) contactData.profile_pic_url = c.imgUrl;
            if (c.verifiedName) {
                contactData.verified_name = c.verifiedName;
                contactData.is_business = true;
            }

            bulkPayload.push(contactData);
        }

        const CHUNK_SIZE = 500;
        for (let i = 0; i < bulkPayload.length; i += CHUNK_SIZE) {
            await upsertContactsBulk(bulkPayload.slice(i, i + CHUNK_SIZE));
        }
    }
};

export const refreshContactInfo = async (sock, jid, companyId, pushName) => {
    if (!jid || jid.includes('status@broadcast')) return;
    const cleanJid = normalizeJid(jid);
    
    if (cleanJid.includes('@lid') || cleanJid.includes('@g.us') || cleanJid.includes('@newsletter')) return;

    try {
        const { data: contact } = await supabase
            .from('contacts')
            .select('profile_pic_url, profile_pic_updated_at, is_business, verified_name, name, push_name')
            .eq('jid', cleanJid)
            .eq('company_id', companyId)
            .maybeSingle();

        const now = new Date();
        const lastUpdate = contact?.profile_pic_updated_at ? new Date(contact.profile_pic_updated_at) : new Date(0);
        const diffHours = (now - lastUpdate) / 1000 / 60 / 60;

        let newPicUrl = null;
        let isBusiness = contact?.is_business || false;
        let verifiedName = contact?.verified_name || null;
        let shouldUpdate = false;

        if (pushName && pushName.trim() !== '') {
            if (!contact?.push_name || contact.push_name !== pushName) {
                shouldUpdate = true;
            }
        }

        if (!contact || diffHours > 48) { 
             try {
                 const businessProfile = await sock.getBusinessProfile(cleanJid);
                 if (businessProfile) {
                     isBusiness = true;
                     verifiedName = businessProfile.description ? (pushName || null) : null; 
                     shouldUpdate = true;
                 }
             } catch (e) {}
        }

        // Tenta buscar foto se não tiver ou se for velha
        if (!contact?.profile_pic_url || diffHours >= 24) {
            try {
                newPicUrl = await sock.profilePictureUrl(cleanJid, 'image');
                if (newPicUrl !== contact?.profile_pic_url) {
                    shouldUpdate = true;
                }
            } catch (e) {}
        }

        if (shouldUpdate) {
            const finalPic = newPicUrl || contact?.profile_pic_url || null;
            const nameToSave = pushName || contact?.push_name;

            await upsertContact(
                cleanJid, 
                companyId, 
                nameToSave, 
                finalPic, 
                false, 
                null, 
                isBusiness,
                verifiedName
            );
        }

    } catch (e) {
        console.error(`⚠️ [CONTACT] Erro no refresh info para ${jid}:`, e.message);
    }
};
