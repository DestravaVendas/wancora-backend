import { createClient } from "@supabase/supabase-js";
import { normalizeJid } from "../../utils/wppParsers.js";
import { Logger } from "../../utils/logger.js"; 
import getRedisClient from "../redisClient.js"; 

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false },
    db: { schema: 'public' },
    global: { headers: { 'x-my-custom-header': 'wancora-backend' } },
    options: { timeout: 60000 }
});

const leadLock = new Set(); 

// 🛡️ LOCK DE LEADS ATÔMICO (ANTI-DUPLICIDADE)
const isLeadLocked = async (companyId, phone) => {
    const redis = getRedisClient();
    const lockKey = `lead_lock:${companyId}:${phone}`;
    
    if (redis && redis.status === 'ready') {
        try {
            // SET NX EX atômico — elimina janela de race condition entre GET e SET
            const acquired = await redis.set(lockKey, '1', 'EX', 5, 'NX');
            return acquired !== 'OK';
        } catch {}
    }
    // Fallback em memória
    if (leadLock.has(lockKey)) return true;
    leadLock.add(lockKey);
    const t = setTimeout(() => leadLock.delete(lockKey), 5000);
    if (typeof t.unref === 'function') t.unref();
    return false;
};

const releaseLeadLock = async (companyId, phone) => {
    const lockKey = `lead_lock:${companyId}:${phone}`;
    leadLock.delete(lockKey);
    try {
        const redis = getRedisClient();
        if (redis && redis.status === 'ready') {
            await redis.del(lockKey);
        }
    } catch {}
};

const safeSupabaseCall = async (operation, retries = 3) => {
    for (let i = 0; i < retries; i++) {
        try {
            const res = await operation();
            if (res && typeof res === 'object' && res.error) {
                throw res.error;
            }
            return res;
        } catch (error) {
            const msg = error?.message || '';
            if (msg.includes('fetch failed') || msg.includes('socket') || msg.includes('timeout')) {
                if (i === retries - 1) throw error; 
                await new Promise(res => setTimeout(res, 1000 * Math.pow(2, i)));
                continue;
            }
            throw error;
        }
    }
};

export { normalizeJid };

const isGenericName = (name, phone) => {
    if (!name) return true;
    const cleanName = name.toString().trim();
    if (cleanName.length < 2) return true; // Nomes de 1 letra são suspeitos
    if (/^[\d\s\+\-\(\)]*$/.test(cleanName)) return true; // Só números/símbolos
    
    // Se o nome contém "@lid", é um ID técnico, não um nome
    if (cleanName.includes('@lid')) return true;

    if (phone && cleanName.replace(/\D/g, '') === phone.replace(/\D/g, '')) return true; // Nome igual telefone
    return !/[a-zA-Z\u00C0-\u00FF]/.test(cleanName); // Sem letras
};

export const updateInstanceStatus = async (sessionId, companyId, data) => {
    try {
        await safeSupabaseCall(() => supabase.from('instances')
            .update({ ...data, updated_at: new Date() })
            .eq('session_id', sessionId)
            .eq('company_id', companyId)
        );
    } catch (e) { }
};

export const updateSyncStatus = async (sessionId, status, percent = 0) => {
    try {
        await safeSupabaseCall(() => supabase.from('instances')
            .update({ sync_status: status, sync_percent: percent, updated_at: new Date() })
            .eq('session_id', sessionId)
        );
    } catch (e) {
        console.error(`❌ [SYNC] Falha ao atualizar status visual:`, e.message);
    }
};

export const upsertContactsBulk = async (contactsArray) => {
    if (!contactsArray || contactsArray.length === 0) return;
    
    const validContacts = contactsArray
        .filter(c => c.jid && c.company_id)
        .map(c => {
            const cleanJid = normalizeJid(c.jid);
            // 🛡️ Só extrai phone de JIDs reais (@s.whatsapp.net) — nunca de @lid ou @g.us
            const purePhone = cleanJid.includes('@s.whatsapp.net')
                ? cleanJid.split('@')[0].replace(/\D/g, '')
                : null;
            const entry = { ...c, jid: cleanJid };
            if (purePhone) entry.phone = purePhone;
            else delete entry.phone;
            return entry;
        });

    if (validContacts.length === 0) return;

    try {
        await safeSupabaseCall(async () => {
            const { error } = await supabase.from('contacts').upsert(validContacts, { onConflict: 'company_id, jid', ignoreDuplicates: false });
            if (error) throw error;
        });
    } catch (e) {
        // Se for erro de rede crítico que nem o safeSupabaseCall salvou, não tenta 1 a 1 para não travar tudo
        const msg = (e.message || '').toLowerCase();
        if (msg.includes('fetch failed') || msg.includes('timeout') || msg.includes('socket')) {
            console.error(`❌ [SYNC] Bulk upsert falhou por rede, abortando fallback para evitar loop. Erro:`, msg);
            return;
        }
        
        console.warn(`⚠️ [SYNC] Bulk upsert falhou (possível erro de constraint), tentando individual...`);
        for (const c of validContacts) {
             try {
                await upsertContact(c.jid, c.company_id, c.name, c.profile_pic_url, !!c.name, c.lid || null, c.is_business, c.verified_name, { push_name: c.push_name, is_ignored: c.is_ignored });
             } catch (singleErr) {}
        }
    }
};

export const upsertContact = async (jid, companyId, incomingName = null, profilePicUrl = null, isFromBook = false, lid = null, isBusiness = false, verifiedName = null, extraData = {}) => {
    try {
        if (!jid || !companyId || jid.includes('status@broadcast') || jid.includes('@newsletter')) return;

        const cleanJid = normalizeJid(jid);
        
        // 🛡️ CORREÇÃO DE LID: Só extrai telefone se NÃO for um LID
        const purePhone = cleanJid.includes('@s.whatsapp.net') ? cleanJid.split('@')[0].replace(/\D/g, '') : null; 
        
        const updateData = { jid: cleanJid, company_id: companyId, updated_at: new Date(), ...extraData };
        if (purePhone) updateData.phone = purePhone; // Só adiciona o phone no payload se ele existir

        if (isBusiness) updateData.is_business = true;
        if (verifiedName) updateData.verified_name = verifiedName;

        const nameClean = incomingName ? incomingName.toString().trim() : '';
        const hasValidName = nameClean.length > 0;
        const isGroupJid = cleanJid.includes('@g.us');
        const isGeneric = isGenericName(incomingName, purePhone);

        if (isGroupJid && hasValidName) {
            // Para grupos e comunidades, o subject oficial sempre é gravado em name e push_name
            updateData.name = nameClean;
            updateData.push_name = nameClean;
        } else if (isFromBook && hasValidName) {
            updateData.name = nameClean;
        } else {
            if (hasValidName && !isGeneric) updateData.push_name = nameClean;
        }
        
        if (profilePicUrl) {
            updateData.profile_pic_url = profilePicUrl;
            updateData.profile_pic_updated_at = new Date(); 
        }

        await safeSupabaseCall(() => supabase.from('contacts').upsert(updateData, { onConflict: 'company_id, jid' }));

        if (lid) {
            const cleanLid = normalizeJid(lid);
            if (cleanLid !== cleanJid) {
                safeSupabaseCall(async () => {
                    const { error } = await supabase.rpc('link_identities', { p_lid: cleanLid, p_phone: cleanJid, p_company_id: companyId });
                    if (error) throw error;
                }).catch(e => {
                    if (e.message) console.error("❌ [SYNC] RPC Error:", e.message);
                });
            }
        }
    } catch (e) {
        console.warn(`⚠️ [SYNC] Falha upsertContact (${jid}):`, e?.message || e);
    }
};

export const ensureLeadExists = async (jid, companyId, pushName, myJid) => {
    if (!jid) return null;
    
    const cleanJid = normalizeJid(jid);
    if (!cleanJid) return null;

    // 🛡️ GUARD LID: O bloqueio de @lid foi removido para permitir a captura de Leads originários 
    // de anúncios com sigilo de número. O 'pushName' salvará a experiência visual.
    const isLid = cleanJid.includes('@lid');


    if (cleanJid.includes('@g.us') || cleanJid.includes('@newsletter') || cleanJid.includes('status@broadcast')) return null; 
    
    if (myJid) {
        const cleanMyJid = normalizeJid(myJid);
        if (cleanMyJid && cleanJid === cleanMyJid) return null;
    }

    let purePhone = cleanJid.split('@')[0].replace(/\D/g, '');
    let contactLookupJid = cleanJid;
    
    // 🛡️ CORREÇÃO DE LID: Tenta resolver o LID no banco antes de prosseguir
    if (isLid) {
        try {
            const { data: idMap } = await supabase.from('identity_map')
                .select('phone_jid')
                .eq('company_id', companyId)
                .eq('lid_jid', cleanJid)
                .maybeSingle();
            
            if (idMap && idMap.phone_jid) {
                contactLookupJid = normalizeJid(idMap.phone_jid);
                purePhone = idMap.phone_jid.split('@')[0].replace(/\D/g, '');
            } else {
                // Se for um LID e não conseguimos mapear para um número real, não criamos um lead
                // pois o CRM exige números de telefone reais.
                return null;
            }
        } catch (e) {
            return null;
        }
    }

    // Telefones normais devem estar entre 8 e 15 dígitos.
    if (purePhone.length < 8 || purePhone.length > 15) return null;

    
    // 🛡️ LOCK: Evita que duas mensagens do mesmo lead criem dois registros no Supabase (com 1 retry curto)
    let locked = await isLeadLocked(companyId, purePhone);
    if (locked) {
        await new Promise(r => setTimeout(r, 400));
        locked = await isLeadLocked(companyId, purePhone);
        if (locked) return null;
    }
    
    try {
        const { data: contact } = await safeSupabaseCall(() => 
            supabase.from('contacts').select('is_ignored, name, push_name, verified_name').eq('jid', contactLookupJid).eq('company_id', companyId).maybeSingle()
        );

        if (contact?.is_ignored) return null; 

        // LÓGICA DE NOME: Prioridade Agenda > Verified > Push > Novo Push
        let finalName = null;
        if (contact) {
            if (contact.name && !isGenericName(contact.name, purePhone)) finalName = contact.name; 
            else if (contact.verified_name && !isGenericName(contact.verified_name, purePhone)) finalName = contact.verified_name;
            else if (contact.push_name && !isGenericName(contact.push_name, purePhone)) finalName = contact.push_name;
        }
        
        // Auto-Healing: Se o nome atual é ruim e temos um pushName novo bom, usa ele
        if ((!finalName || isGenericName(finalName, purePhone)) && pushName && !isGenericName(pushName, purePhone)) {
            finalName = pushName;
            // Persiste o novo nome descoberto no contato apenas se for realmente melhor
            await supabase.from('contacts').update({ push_name: pushName, updated_at: new Date() }).eq('jid', contactLookupJid).eq('company_id', companyId);
        }

        // Busca variantes com/sem 9º dígito BR e sem DDI 55 (10/11 dígitos) para jamais duplicar lead no CRM
        const phoneVariantSet = new Set([purePhone]);
        if (purePhone.startsWith('55') && purePhone.length === 13 && purePhone[4] === '9') {
            phoneVariantSet.add(purePhone.slice(0, 4) + purePhone.slice(5)); // 55 + DD + 8
            phoneVariantSet.add(purePhone.slice(2)); // DD + 9 + 8 (11 dígitos)
            phoneVariantSet.add(purePhone.slice(2, 4) + purePhone.slice(5)); // DD + 8 (10 dígitos)
        } else if (purePhone.startsWith('55') && purePhone.length === 12) {
            phoneVariantSet.add(purePhone.slice(0, 4) + '9' + purePhone.slice(4)); // 55 + DD + 9 + 8
            phoneVariantSet.add(purePhone.slice(2)); // DD + 8 (10 dígitos)
            phoneVariantSet.add(purePhone.slice(2, 4) + '9' + purePhone.slice(4)); // DD + 9 + 8 (11 dígitos)
        }
        const phoneVariants = Array.from(phoneVariantSet);

        const { data: existing } = await safeSupabaseCall(() => 
            supabase.from('leads').select('id, name').in('phone', phoneVariants).eq('company_id', companyId).limit(1).maybeSingle()
        );

        if (existing) {
            // Auto-Healing Lead: Atualiza lead se o nome dele for genérico e agora temos um bom
            const currentNameIsBad = !existing.name || isGenericName(existing.name, purePhone);
            const newNameIsGood = finalName && !isGenericName(finalName, purePhone);

            if (currentNameIsBad && newNameIsGood) {
                await supabase.from('leads').update({ name: finalName }).eq('id', existing.id).eq('company_id', companyId);
            }
            return existing.id;
        }

        // Se ainda for nulo ou genérico, manda NULL (Frontend formata)
        if (finalName && isGenericName(finalName, purePhone)) {
            finalName = null;
        }

        // Respeita o funil de entrada padrão configurado pelo usuário (pipelines.is_default = true)
        let defaultPipelineId = null;
        const { data: defaultPipe } = await supabase
            .from('pipelines')
            .select('id')
            .eq('company_id', companyId)
            .eq('is_default', true)
            .order('created_at', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (defaultPipe?.id) {
            defaultPipelineId = defaultPipe.id;
        } else {
            const { data: firstPipe } = await supabase
                .from('pipelines')
                .select('id')
                .eq('company_id', companyId)
                .order('created_at', { ascending: true })
                .limit(1)
                .maybeSingle();
            defaultPipelineId = firstPipe?.id || null;
        }

        let stageQuery = supabase
            .from('pipeline_stages')
            .select('id')
            .eq('company_id', companyId)
            .order('position', { ascending: true })
            .limit(1);

        if (defaultPipelineId) {
            stageQuery = stageQuery.eq('pipeline_id', defaultPipelineId);
        }

        let { data: stage } = await stageQuery.maybeSingle();

        // Fallback: se o funil padrão estiver vazio (sem etapas), pega a 1ª etapa disponível da empresa
        if (!stage?.id && defaultPipelineId) {
            const { data: fallbackStage } = await supabase
                .from('pipeline_stages')
                .select('id')
                .eq('company_id', companyId)
                .order('position', { ascending: true })
                .limit(1)
                .maybeSingle();
            stage = fallbackStage;
        }

        const { data: newLead } = await safeSupabaseCall(() => 
            supabase.from('leads').insert({
                company_id: companyId,
                phone: purePhone,
                name: finalName, 
                status: 'new',
                pipeline_stage_id: stage?.id,
                position: Date.now()
            }).select('id').single()
        );

        return newLead?.id;

    } catch (e) {
        Logger.error('baileys', `Erro ao criar lead ${purePhone}`, { error: e.message }, companyId);
        return null;
    } finally {
        await releaseLeadLock(companyId, purePhone);
    }
};

export const upsertMessage = async (msgData) => {
    try {
        if (msgData.remote_jid.includes('status@broadcast')) return;
        const cleanRemoteJid = normalizeJid(msgData.remote_jid);

        const finalData = { ...msgData, remote_jid: cleanRemoteJid };
        Object.keys(finalData).forEach(key => finalData[key] === undefined && delete finalData[key]);

        await safeSupabaseCall(async () => {
            const { error: msgErr } = await supabase.from('messages').upsert(finalData, { onConflict: 'remote_jid, whatsapp_id' });
            if (msgErr) throw msgErr;

            // 🛡️ CORREÇÃO CRÍTICA: Salva/Atualiza o contato MESMO SE A MENSAGEM FOR ENVIADA POR VOCÊ (from_me: true)
            // Nunca envia phone: null destrutivo (omite quando ausente ou > 15 dígitos E.164)
            const contactPayload = {
                jid: cleanRemoteJid,
                company_id: msgData.company_id,
                last_message_at: msgData.created_at || new Date()
            };
            if (cleanRemoteJid.includes('@s.whatsapp.net')) {
                const candidatePhone = cleanRemoteJid.split('@')[0].replace(/\D/g, '');
                if (candidatePhone.length >= 8 && candidatePhone.length <= 15) {
                    contactPayload.phone = candidatePhone;
                }
            }

            const { error: contactErr } = await supabase.from('contacts').upsert(contactPayload, { onConflict: 'company_id, jid' });
            if (contactErr) throw contactErr;
        });
    } catch (e) {
        console.error(`❌ [SYNC] Erro upsertMessage:`, e.message);
    }
};

export const updateCampaignStats = async (campaignId, status) => {
    try {
        await supabase.rpc('increment_campaign_count', { p_campaign_id: campaignId, p_field: status });
    } catch (e) { }
};

export const deleteSessionData = async (sessionId, companyId) => {
    await supabase.from('instances').update({ status: 'disconnected', qrcode_url: null }).eq('session_id', sessionId).eq('company_id', companyId);
    await supabase.from('baileys_auth_state').delete().eq('session_id', sessionId);
};
