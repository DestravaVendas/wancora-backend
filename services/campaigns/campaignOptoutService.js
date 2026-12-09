// =============================================================================
// 🛡️ CAMPAIGN OPTOUT, SEQUENCE & MATERIALS SERVICE
// =============================================================================
// Centraliza:
// 1. Lista de Leads Cancelados (campaign_optouts) + cancelamento de cadências
// 2. Detecção de interesse explícito para reativação automática
// 3. Envio de sequências multi-blocos (+) e materiais sob demanda (incluindo .html)
// =============================================================================

import { createClient } from '@supabase/supabase-js';
import { sendMessage } from '../baileys/sender.js';
import { formatTinyInstruction } from '../../utils/tinyFont.js';
import { aiStateStore } from '../ai/aiStateStore.js';
import { delay } from 'baileys';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const normalizePhoneVariants = (phoneOrJid) => {
    const digits = String(phoneOrJid || '').split('@')[0].replace(/\D/g, '');
    if (!digits) return [];
    const set = new Set([digits]);
    if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
        set.add(digits.slice(0, 4) + digits.slice(5));
        set.add(digits.slice(2));
    } else if (digits.startsWith('55') && digits.length === 12) {
        set.add(digits.slice(0, 4) + '9' + digits.slice(4));
        set.add(digits.slice(2));
    } else if (digits.length === 10 || digits.length === 11) {
        set.add(`55${digits}`);
    }
    return Array.from(set);
};

// Sinais passivos que NÃO representam retorno de interesse
const PASSIVE_ACK_RX = /^(ok|okay|blz|beleza|obrigad[oa]|valeu|vlw|tmj|tudo bem|certo|entendi|show|top|perfeito|tranquilo|disponha|igualmente|am[eé]m|👍+|🙏+|👌+|✅+|😊+|🤝+)$/i;

// Sinais explícitos de reversão ("mudei de ideia", "agora tenho interesse")
const REVERSAL_INTEREST_RX = /\b(mudei de ideia|voltei atr[aá]s|agora tenho interesse|agora quero|quero retomar|podemos conversar agora|agora posso falar)\b/i;

// Sinais claros de interesse explícito para reativar um lead da lista de cancelados
const EXPLICIT_INTEREST_RX = /\b(tenho interesse|fiquei interessad[oa]|mudei de ideia|voltei atr[aá]s|quero saber mais|me explica|como funciona|quanto custa|qual o valor|qual o pre[cç]o|me passa (?:o )?(?:valor|pre[cç]o|or[cç]amento)|quero (?:um )?or[cç]amento|quero (?:ver|receber) (?:a )?(?:proposta|apresenta[cç][aã]o|cat[aá]logo)|me manda|pode mandar|pode enviar|me envia|quero contratar|quero comprar|quero fechar|vamos fechar|quero agendar|vamos agendar|marcar reuni[aã]o|pode ligar|pode me ligar|pode falar|tenho d[uú]vida|gostaria de saber|me chama|ainda est[aá] dispon[ií]vel|ainda tem)\b/i;

// Sinais claros de recusa / desinteresse / pedido de parada (Anti-Ban & Zero Insistência)
const REFUSAL_OR_DISINTEREST_RX = /\b(n[aã]o tenho interesse|n[aã]o temos interesse|sem interesse|n[aã]o me interessa|n[aã]o interessa|n[aã]o quero|n[aã]o queremos|n[aã]o preciso|n[aã]o precisamos|n[aã]o precisa|n[aã]o gostaria|agora n[aã]o|no momento n[aã]o|n[aã]o,?\s*obrigad[oa]|obrigad[oa],?\s*n[aã]o|agrade[cç]o,?\s*mas n[aã]o|dispenso|pode tirar|tire meu n[uú]mero|tira meu n[uú]mero|tira(?:r)? meu contato|remova meu n[uú]mero|remove meu n[uú]mero|remove(?:r)? da lista|tirar da lista|sair da lista|pare de mandar|para de mandar|para de me mandar|pare de me mandar|n[aã]o me mande|n[aã]o mande mais|n[aã]o me chame|n[aã]o me ligue|n[aã]o entr[ae] mais em contato|n[aã]o incomode|deixe em paz|spam|vou bloquear|bloqueado|j[aá] tenho fornecedor|j[aá] temos fornecedor|j[aá] fechamos|n[aã]o trabalhamos com isso)\b/i;

export const detectRefusalOrDisinterest = (text) => {
    const clean = String(text || '').trim();
    if (!clean || clean.length < 3) return false;
    // Se a frase contém reversão explícita forte ("mudei de ideia, agora tenho interesse"), não trata como recusa
    if (REVERSAL_INTEREST_RX.test(clean) && !/\b(n[aã]o tenho interesse|pare de mandar|para de mandar|tirar da lista|sair da lista|spam|vou bloquear)\b/i.test(clean)) {
        return false;
    }
    return REFUSAL_OR_DISINTEREST_RX.test(clean);
};

/**
 * Auditoria retroativa antes de enviar qualquer cadência ou disparo:
 * Lê as últimas mensagens recebidas do cliente em `messages` (mesmo de números prospectados antes de hoje ou via @lid).
 * Se detectar recusa/desinteresse sem reativação posterior, move imediatamente para Lista de Cancelados!
 */
export const auditHistoryForRefusal = async (companyId, phoneOrJid, { campaignId = null, flowId = null, leadId = null, leadName = null } = {}) => {
    const variants = normalizePhoneVariants(phoneOrJid);
    if (!companyId || variants.length === 0) return { refused: false };

    const jidVariants = variants.map(v => `${v}@s.whatsapp.net`);
    const allJids = new Set(jidVariants);
    try {
        // Inclui @lid associados via identity_map para não perder recusas salvas sob LID
        const { data: lidRows } = await supabase
            .from('identity_map')
            .select('lid_jid')
            .eq('company_id', companyId)
            .in('phone_jid', jidVariants);
        for (const r of (lidRows || [])) {
            if (r.lid_jid) allJids.add(r.lid_jid);
        }

        const { data: msgs } = await supabase
            .from('messages')
            .select('content, created_at, from_me')
            .eq('company_id', companyId)
            .in('remote_jid', Array.from(allJids))
            .eq('from_me', false)
            .order('created_at', { ascending: false })
            .limit(8);

        if (!msgs || msgs.length === 0) return { refused: false };

        // Analisa da mais recente para a mais antiga:
        // Na mesma mensagem, recusa tem precedência absoluta; reativação só vale se a mensagem mais recente tiver interesse sem recusa!
        for (const m of msgs) {
            const txt = String(m.content || '').trim();
            if (!txt) continue;
            if (detectRefusalOrDisinterest(txt)) {
                await markLeadOptedOut({
                    companyId,
                    campaignId,
                    flowId,
                    leadId,
                    phone: variants[0],
                    leadName,
                    reason: 'history_refusal_detected',
                    lastMessage: txt
                });
                return { refused: true, message: txt };
            }
            if (looksLikeExplicitInterest(txt)) {
                return { refused: false, explicitInterest: true };
            }
        }
    } catch {}
    return { refused: false };
};

export const looksLikeExplicitInterest = (text) => {
    const clean = String(text || '').trim();
    if (!clean || clean.length < 3) return false;
    if (PASSIVE_ACK_RX.test(clean)) return false;
    // Se contém sinal de recusa na mesma frase (ex: "não precisa enviar proposta"), NÃO é interesse (salvo reversão explícita)
    if (REFUSAL_OR_DISINTEREST_RX.test(clean) && !REVERSAL_INTEREST_RX.test(clean)) return false;
    return EXPLICIT_INTEREST_RX.test(clean);
};

/**
 * Verifica se o lead está ativo na lista de cancelados (opted_out).
 * Regra Oficial (Decisão #2):
 *   - Opt-out GLOBAL (campaign_id IS NULL && flow_id IS NULL) bloqueia TODAS as campanhas/fluxos da empresa.
 *   - Opt-out LOCAL (campaign_id ou flow_id preenchido — quando a campanha tinha "Manter ativo para outras campanhas")
 *     bloqueia APENAS aquela campanha ou fluxo específico (não vaza para outras campanhas).
 *   - Se nem campaignId nem flowId forem passados (checagem genérica), retorna qualquer opt-out global ativo.
 */
export const getActiveOptout = async (companyId, phoneOrJid, { campaignId = null, flowId = null } = {}) => {
    const variants = normalizePhoneVariants(phoneOrJid);
    if (!companyId || variants.length === 0) return null;

    try {
        const { data, error } = await supabase
            .from('campaign_optouts')
            .select('*')
            .eq('company_id', companyId)
            .in('phone', variants)
            .eq('status', 'opted_out')
            .order('opted_out_at', { ascending: false })
            .limit(20);

        if (error || !data || data.length === 0) return null;

        // 1. Match exato da campanha/fluxo atual
        if (campaignId) {
            const campMatch = data.find(r => r.campaign_id === campaignId);
            if (campMatch) return campMatch;
        }
        if (flowId) {
            const flowMatch = data.find(r => r.flow_id === flowId);
            if (flowMatch) return flowMatch;
        }
        // 2. Opt-out global da empresa (campaign_id IS NULL && flow_id IS NULL)
        const globalMatch = data.find(r => !r.campaign_id && !r.flow_id);
        return globalMatch || null;
    } catch {
        return null;
    }
};

/**
 * Reativa um lead da lista de cancelados quando ele demonstra interesse explícito (ou manualmente pela UI).
 */
export const reactivateOptedOutLead = async (companyId, phoneOrJid, { campaignId = null, flowId = null } = {}) => {
    const variants = normalizePhoneVariants(phoneOrJid);
    if (!companyId || variants.length === 0) return false;

    try {
        let q = supabase
            .from('campaign_optouts')
            .update({
                status: 'reactivated',
                reactivated_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            })
            .eq('company_id', companyId)
            .in('phone', variants)
            .eq('status', 'opted_out');

        if (campaignId) q = q.or(`campaign_id.eq.${campaignId},and(campaign_id.is.null,flow_id.is.null)`);
        else if (flowId) q = q.or(`flow_id.eq.${flowId},and(campaign_id.is.null,flow_id.is.null)`);

        const { error } = await q;
        if (error) {
            console.warn(`⚠️ [OPTOUT] Falha ao reativar lead ${variants[0]}:`, error.message);
            return false;
        }
        return true;
    } catch {
        return false;
    }
};

/**
 * Envia um item de material (arquivo .html, PDF, imagem, vídeo, áudio, link ou texto) com instrução curta em fonte pequena.
 */
export const sendCampaignMaterialItem = async ({
    sessionId,
    companyId,
    to,
    material,
    customCaption = '',
    origin = 'ai'
}) => {
    if (!sessionId || !to || !material) return { sent: false, error: 'Parâmetros inválidos.' };

    const rawType = String(material.type || (material.url ? 'document' : 'text')).toLowerCase();
    const mType = ['html', 'file', 'pdf'].includes(rawType) ? 'document' : rawType;
    const tinyInst = material.instruction ? formatTinyInstruction(material.instruction) : '';
    const baseText = String(customCaption || material.caption || material.text || '').trim();

    if (mType === 'link' || mType === 'text') {
        const linkPart = material.url ? String(material.url).trim() : '';
        const composed = [tinyInst, baseText, linkPart].filter(Boolean).join('\n\n');
        if (!composed) return { sent: false, error: 'Conteúdo vazio.' };
        await sendMessage({
            sessionId,
            companyId,
            to,
            type: 'text',
            content: composed,
            origin,
            timingConfig: { min_delay_seconds: 1, max_delay_seconds: 3, skip_presence: false }
        });
        return { sent: true, type: mType, title: material.title || 'Link/Texto' };
    }

    if (!material.url) return { sent: false, error: 'URL do material ausente.' };

    const composedCaption = mType === 'ptt_live'
        ? ''
        : [tinyInst, baseText].filter(Boolean).join('\n\n');

    await sendMessage({
        sessionId,
        companyId,
        to,
        type: mType === 'audio' ? 'audio' : mType,
        url: material.url,
        caption: composedCaption,
        fileName: material.fileName || undefined,
        mimetype: material.mimetype || undefined,
        ptt: mType === 'ptt_live',
        simulateRecordingSeconds: mType === 'ptt_live' ? (Number(material.simulateRecordingSeconds) || 5) : undefined,
        origin,
        timingConfig: { min_delay_seconds: 1, max_delay_seconds: 3 }
    });

    if (mType === 'ptt_live' && (tinyInst || baseText)) {
        await delay(2000);
        await sendMessage({
            sessionId,
            companyId,
            to,
            type: 'text',
            content: [tinyInst, baseText].filter(Boolean).join('\n\n'),
            origin,
            timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2 }
        });
    }

    return { sent: true, type: mType, title: material.title || material.fileName || mType };
};

/**
 * Envia uma sequência (+) de blocos (Texto, Imagem, Vídeo, Áudio PTT, Documento/HTML, Link)
 * com pequeno intervalo humanizado entre cada bloco.
 */
export const sendCampaignSequenceBlocks = async ({
    sessionId,
    companyId,
    to,
    blocks = [],
    renderTextFn,
    origin = 'campaign',
    skipPresence = false
}) => {
    if (!Array.isArray(blocks) || blocks.length === 0) return 0;
    let sentCount = 0;

    for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        if (!blk) continue;

        if (i > 0) {
            await delay(2200 + Math.floor(Math.random() * 1800));
        }

        const rawBType = String(blk.type || 'text').toLowerCase();
        const bType = ['html', 'file', 'pdf'].includes(rawBType) ? 'document' : rawBType;
        const rawText = blk.text || blk.content || blk.caption || '';
        const rendered = renderTextFn ? renderTextFn(rawText) : rawText;
        const tinyInst = blk.instruction ? formatTinyInstruction(blk.instruction) : '';

        if (bType === 'text' || bType === 'link') {
            const urlPart = blk.url ? String(blk.url).trim() : '';
            const content = [tinyInst, rendered, urlPart].filter(Boolean).join('\n\n');
            if (!content) continue;
            await sendMessage({
                sessionId,
                companyId,
                to,
                type: 'text',
                content,
                origin,
                timingConfig: {
                    min_delay_seconds: skipPresence ? 0 : 1,
                    max_delay_seconds: skipPresence ? 0 : 4,
                    skip_presence: skipPresence
                }
            });
            sentCount++;
        } else if (blk.url) {
            const caption = bType === 'ptt_live'
                ? ''
                : [tinyInst, rendered].filter(Boolean).join('\n\n');

            await sendMessage({
                sessionId,
                companyId,
                to,
                type: bType,
                url: blk.url,
                caption,
                fileName: blk.fileName || undefined,
                mimetype: blk.mimetype || undefined,
                ptt: bType === 'ptt_live',
                simulateRecordingSeconds: bType === 'ptt_live' ? (Number(blk.simulateRecordingSeconds) || 5) : undefined,
                origin,
                timingConfig: {
                    min_delay_seconds: skipPresence ? 0 : 1,
                    max_delay_seconds: skipPresence ? 0 : 4,
                    skip_presence: skipPresence
                }
            });
            if (bType === 'ptt_live' && (tinyInst || rendered)) {
                await delay(2000);
                await sendMessage({
                    sessionId,
                    companyId,
                    to,
                    type: 'text',
                    content: [tinyInst, rendered].filter(Boolean).join('\n\n'),
                    origin,
                    timingConfig: { min_delay_seconds: 1, max_delay_seconds: 2, skip_presence: skipPresence }
                });
            }
            sentCount++;
        }
    }

    return sentCount;
};

/**
 * Registra o lead na Lista de Cancelados (Opt-Out), encerra imediatamente suas cadências futuras
 * e envia opcionalmente o material/link de despedida configurado na campanha.
 */
export const markLeadOptedOut = async ({
    companyId,
    campaignId = null,
    flowId = null,
    leadId = null,
    phone,
    leadName = null,
    reason = 'not_interested',
    lastMessage = '',
    optoutConfig = null,
    sessionId = null,
    remoteJid = null
}) => {
    const cleanPhone = String(phone || remoteJid || '').split('@')[0].replace(/\D/g, '');
    if (!companyId || !cleanPhone) return { ok: false, error: 'Telefone inválido.' };

    const variants = normalizePhoneVariants(cleanPhone);
    const nowIso = new Date().toISOString();
    // Decisão #2: Global por padrão (anti-ban). Se a campanha marcou "Manter ativo para outras campanhas/atendimento"
    // (`allow_other_campaigns === true`), restringe o opt-out apenas a esta campanha/fluxo.
    const isLocalScope = Boolean(optoutConfig?.allow_other_campaigns) && Boolean(campaignId || flowId);

    // 1. Cancela cadências futuras (globais ou apenas desta campanha/fluxo conforme escopo)
    try {
        let cadQ = supabase
            .from('campaign_cadence_enrollments')
            .update({
                status: 'discarded',
                discard_reason: `Opt-out: ${reason}`,
                next_send_at: null,
                updated_at: nowIso
            })
            .eq('company_id', companyId)
            .in('phone', variants)
            .eq('status', 'active');
        if (isLocalScope && campaignId) cadQ = cadQ.eq('campaign_id', campaignId);
        const { error: cadErr } = await cadQ;
        if (cadErr) console.warn(`⚠️ [OPTOUT] Falha ao cancelar cadências para ${cleanPhone}:`, cadErr.message);
    } catch {}

    try {
        let flowQ = supabase
            .from('campaign_flow_runs')
            .update({
                status: 'stopped',
                opt_out: true,
                completed_at: nowIso,
                updated_at: nowIso
            })
            .eq('company_id', companyId)
            .in('phone', variants)
            .in('status', ['running', 'waiting_delay', 'waiting_reply']);
        if (isLocalScope && flowId) flowQ = flowQ.eq('flow_id', flowId);
        const { error: flowErr } = await flowQ;
        if (flowErr) console.warn(`⚠️ [OPTOUT] Falha ao parar flow runs para ${cleanPhone}:`, flowErr.message);
    } catch {}

    // 2. Envia material/link de despedida se configurado na campanha
    let farewellMaterialSent = false;
    const farewellMat = optoutConfig?.farewell_material;
    if (
        optoutConfig?.send_farewell_material &&
        farewellMat &&
        (farewellMat.url || farewellMat.caption || farewellMat.text) &&
        sessionId &&
        (remoteJid || cleanPhone)
    ) {
        try {
            const res = await sendCampaignMaterialItem({
                sessionId,
                companyId,
                to: remoteJid || `${cleanPhone}@s.whatsapp.net`,
                material: farewellMat,
                origin: 'ai'
            });
            farewellMaterialSent = Boolean(res?.sent);
        } catch (err) {
            console.warn(`⚠️ [OPTOUT] Falha ao enviar material de despedida para ${cleanPhone}:`, err.message);
        }
    }

    // 3. Persiste na tabela campaign_optouts (global se !isLocalScope, ou restrito a campaign_id/flow_id se isLocalScope)
    const targetCampaignId = isLocalScope ? (campaignId || null) : null;
    const targetFlowId = isLocalScope ? (flowId || null) : null;
    try {
        let existingQ = supabase
            .from('campaign_optouts')
            .select('id')
            .eq('company_id', companyId)
            .in('phone', variants)
            .eq('status', 'opted_out')
            .limit(1);

        if (targetCampaignId) existingQ = existingQ.eq('campaign_id', targetCampaignId);
        else if (targetFlowId) existingQ = existingQ.eq('flow_id', targetFlowId);
        else existingQ = existingQ.is('campaign_id', null).is('flow_id', null);

        const { data: existing } = await existingQ.maybeSingle();

        if (existing?.id) {
            const { error: updErr } = await supabase
                .from('campaign_optouts')
                .update({
                    reason,
                    last_message: String(lastMessage || '').slice(0, 500),
                    farewell_material_sent: farewellMaterialSent,
                    opted_out_at: nowIso,
                    updated_at: nowIso
                })
                .eq('id', existing.id)
                .eq('company_id', companyId);
            if (updErr) console.warn(`⚠️ [OPTOUT] Falha update campaign_optouts:`, updErr.message);
        } else {
            const { error: insErr } = await supabase
                .from('campaign_optouts')
                .insert({
                    company_id: companyId,
                    campaign_id: targetCampaignId,
                    flow_id: targetFlowId,
                    lead_id: leadId || null,
                    phone: cleanPhone,
                    lead_name: leadName || null,
                    reason,
                    status: 'opted_out',
                    last_message: String(lastMessage || '').slice(0, 500),
                    farewell_material_sent: farewellMaterialSent,
                    opted_out_at: nowIso,
                    updated_at: nowIso
                });
            if (insErr) console.warn(`⚠️ [OPTOUT] Falha insert campaign_optouts:`, insErr.message);
        }
    } catch (err) {
        console.warn(`⚠️ [OPTOUT] Erro ao gravar campaign_optouts (verifique se SQL foi aplicado):`, err.message);
    }

    // Limpa sessão ativa de agente para encerrar o fluxo educadamente
    await aiStateStore.clearActiveAgentSession?.(companyId, cleanPhone).catch?.(() => {});

    return {
        ok: true,
        phone: cleanPhone,
        farewellMaterialSent,
        message: farewellMaterialSent
            ? 'Lead adicionado à lista de cancelados, cadências futuras encerradas e material de despedida enviado.'
            : 'Lead adicionado à lista de cancelados e cadências futuras encerradas.'
    };
};

export const campaignOptoutService = {
    normalizePhoneVariants,
    detectRefusalOrDisinterest,
    auditHistoryForRefusal,
    looksLikeExplicitInterest,
    getActiveOptout,
    reactivateOptedOutLead,
    sendCampaignMaterialItem,
    sendCampaignSequenceBlocks,
    markLeadOptedOut
};
