import { createClient } from "@supabase/supabase-js";
import { whatsappGateway } from "../gateway/whatsappGateway.js";
import { getSessionId } from "../../controllers/whatsappController.js";
import { normalizeJid } from "../../utils/wppParsers.js";
import { getDriveClient } from "../../utils/googleDrive.js";

const MAX_DRIVE_SEND_BYTES = 25 * 1024 * 1024; // 25MB (evita OOM em RAM)
const DRIVE_ID_REGEX = /^[a-zA-Z0-9_-]{10,128}$/;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

/**
 * Ferramenta: Buscar Arquivos no Google Drive
 */
export const searchFiles = async (companyId, query, folderId = null) => {
    try {
        const cleanQuery = String(query || '').trim();

        // 1. Se há pasta alvo configurada no Agente Sênior, busca restrita à pasta no cache primeiro
        if (folderId) {
            let q = supabase
                .from('drive_cache')
                .select('google_id, name, mime_type')
                .eq('company_id', companyId)
                .eq('parent_id', folderId)
                .neq('mime_type', 'application/vnd.google-apps.folder');
            if (cleanQuery) q = q.ilike('name', `%${cleanQuery}%`);
            const { data: folderFiles } = await q.limit(10);
            if (folderFiles && folderFiles.length > 0) {
                return {
                    success: true,
                    message: "Encontrei estes arquivos na pasta configurada do Drive:",
                    files: folderFiles.map(f => ({ id: f.google_id, name: f.name, type: f.mime_type }))
                };
            }
        } else if (cleanQuery) {
            // 1b. Busca global no cache do Supabase (Fuzzy Search)
            const { data: cachedFiles, error: rpcError } = await supabase.rpc('search_drive_files', {
                p_company_id: companyId,
                p_query: cleanQuery,
                p_limit: 5
            });

            if (!rpcError && cachedFiles && cachedFiles.length > 0) {
                return { 
                    success: true, 
                    message: "Encontrei estes arquivos no Drive:",
                    files: cachedFiles.map(f => ({ id: f.google_id, name: f.name, type: f.mime_type }))
                };
            }
        }

        // 2. Fallback: Busca direta na API do Google Drive (respeitando folderId se configurado)
        const drive = await getDriveClient(companyId);
        if (!drive) return { success: false, error: "Integração com Google Drive não configurada ou expirada." };

        const safeQuery = cleanQuery.replace(/'/g, "\\'");
        const parts = ["trashed = false", "mimeType != 'application/vnd.google-apps.folder'"];
        if (safeQuery) parts.push(`name contains '${safeQuery}'`);
        if (folderId) parts.push(`'${String(folderId).replace(/'/g, "\\'")}' in parents`);

        const res = await drive.files.list({
            q: parts.join(' and '),
            fields: 'files(id, name, mimeType, webViewLink)',
            pageSize: 5
        });

        if (!res.data.files || res.data.files.length === 0) {
            return { success: true, message: "Não encontrei nenhum arquivo com esse nome no Drive." };
        }

        return { 
            success: true, 
            message: "Encontrei estes arquivos no Drive:",
            files: res.data.files.map(f => ({ id: f.id, name: f.name, type: f.mimeType }))
        };

    } catch (e) {
        console.error("[TOOL] Erro ao buscar arquivos:", e);
        return { success: false, error: "Falha técnica ao acessar o Google Drive." };
    }
};

/**
 * Ferramenta: Enviar Arquivo do Google Drive via WhatsApp
 */
export const sendFile = async (companyId, remoteJid, googleId, preferredSessionId = null, allowedFolderId = null) => {
    try {
        const safeGoogleId = String(googleId || '').trim();
        if (!DRIVE_ID_REGEX.test(safeGoogleId)) {
            return { success: false, error: "ID de arquivo do Google Drive inválido." };
        }

        const drive = await getDriveClient(companyId);
        if (!drive) return { success: false, error: "Integração com Google Drive não configurada." };

        // 1. Busca metadados do arquivo (incluindo parents para validação de escopo de pasta)
        const fileMetadata = await drive.files.get({
            fileId: safeGoogleId,
            fields: 'id, name, mimeType, size, webViewLink, parents, trashed'
        });

        const { name, mimeType, size, webViewLink, parents, trashed } = fileMetadata.data;
        if (trashed) {
            return { success: false, error: "Arquivo não disponível (está na lixeira)." };
        }
        if (allowedFolderId && (!Array.isArray(parents) || !parents.includes(allowedFolderId))) {
            return { success: false, error: "Acesso negado: o arquivo não pertence à pasta autorizada para este agente." };
        }

        const sessionId = preferredSessionId || await getSessionId(companyId);
        if (!sessionId) return { success: false, error: "Sessão do WhatsApp não encontrada." };

        if (size && Number(size) > MAX_DRIVE_SEND_BYTES) {
            await whatsappGateway.sendText({
                sessionId,
                companyId,
                to: remoteJid,
                text: `📁 *${name}* (${Math.round(Number(size) / 1024 / 1024)}MB)\n\nAcesse o arquivo pelo link:\n${webViewLink || ''}`,
                origin: 'ai'
            });
            return { success: true, message: `Arquivo grande; link do Drive enviado para o cliente.` };
        }

        // 2. Baixa o conteúdo do arquivo
        const res = await drive.files.get(
            { fileId: safeGoogleId, alt: 'media' },
            { responseType: 'arraybuffer', maxContentLength: MAX_DRIVE_SEND_BYTES }
        );

        const buffer = Buffer.from(res.data);
        if (buffer.length > MAX_DRIVE_SEND_BYTES) {
            return { success: false, error: "Arquivo excede o limite de 25MB para envio direto pelo WhatsApp." };
        }

        // 3. Envia via Gateway detectando mídia nativa (foto, vídeo, áudio ou documento)
        const sendType = mimeType?.startsWith('image/')
            ? 'image'
            : mimeType?.startsWith('video/')
                ? 'video'
                : mimeType?.startsWith('audio/')
                    ? 'audio'
                    : 'document';

        await whatsappGateway.send({
            sessionId,
            companyId,
            to: remoteJid,
            type: sendType,
            url: buffer,
            caption: sendType === 'image' || sendType === 'video' ? name.replace(/\.[^.]+$/, '') : undefined,
            fileName: name,
            mimetype: mimeType,
            origin: 'ai'
        });

        return { success: true, message: `Arquivo '${name}' enviado com sucesso para o cliente.` };

    } catch (e) {
        console.error("[TOOL] Erro ao enviar arquivo:", e);
        return { success: false, error: "Falha ao baixar ou enviar o arquivo do Google Drive." };
    }
};

/**
 * Ferramenta: Agendar Reunião
 */
export const scheduleMeeting = async (companyId, leadId, title, dateISO, description, userId, timezoneOffset = '-03:00') => {
    try {
        // Se dateISO vier sem Z e sem offset ([+-]HH:MM), aplica offset BRT padrão (-03:00) para evitar deslocamento de 3h em servidores UTC
        let normalizedIso = typeof dateISO === 'string' ? dateISO.trim() : '';
        if (normalizedIso && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(normalizedIso)) {
            normalizedIso = `${normalizedIso}${timezoneOffset}`;
        }
        const safeDate = new Date(normalizedIso);
        if (!normalizedIso || isNaN(safeDate.getTime())) {
            console.error("[TOOL] scheduleMeeting recebeu data inválida:", dateISO);
            return { success: false, error: "A data informada no agendamento é inválida. Por favor, forneça o parâmetro 'dateISO' com uma data e hora válidas (ex: YYYY-MM-DDTHH:mm:ss-03:00)." };
        }

        // Rejeita datas no passado (tolerância de 1 min)
        if (safeDate.getTime() < Date.now() - 60_000) {
            return { success: false, error: "Não é possível agendar em uma data ou horário que já passou. Ofereça outro horário futuro." };
        }

        const endTime = new Date(safeDate.getTime() + 30 * 60000);

        // Verifica conflito com agendamentos confirmados no mesmo intervalo
        const { data: conflicts } = await supabase
            .from('appointments')
            .select('id, start_time, end_time')
            .eq('company_id', companyId)
            .eq('status', 'confirmed')
            .lt('start_time', endTime.toISOString())
            .gt('end_time', safeDate.toISOString())
            .limit(1);

        if (conflicts && conflicts.length > 0) {
            return { success: false, error: "Este horário já está ocupado na agenda. Consulte check_availability e ofereça outro horário livre." };
        }

        const { data, error } = await supabase.from('appointments').insert({
            company_id: companyId,
            user_id: userId, // Dono do lead ou admin
            lead_id: leadId,
            title: title || 'Reunião Agendada via IA',
            description: description || 'Agendamento automático.',
            start_time: safeDate.toISOString(),
            end_time: endTime.toISOString(), // Padrão 30min
            status: 'confirmed',
            is_task: false,
            origin: 'ai_agent'
        }).select().single();

        if (error) throw error;
        return { success: true, appointmentId: data.id, message: "Agendamento confirmado no sistema com sucesso." };
    } catch (e) {
        console.error("[TOOL] Erro ao agendar:", e);
        return { success: false, error: "Falha ao criar agendamento no banco de dados. Informe ao cliente que houve um erro técnico." };
    }
};

/**
 * Ferramenta: Transferir para Humano e Enviar Relatório
 */
export const handoffAndReport = async (companyId, leadId, remoteJid, summary, reason, reportingPhones, preferredSessionId = null) => {
    try {
        // 1. Pausa o Bot no banco (espelho visual) — resolve leadId por telefone se vier null
        let targetLeadId = leadId;
        if (!targetLeadId && remoteJid) {
            const cleanPhone = String(remoteJid).split('@')[0].replace(/\D/g, '');
            const { data: foundLead } = await supabase
                .from('leads')
                .select('id')
                .eq('company_id', companyId)
                .eq('phone', cleanPhone)
                .maybeSingle();
            targetLeadId = foundLead?.id || null;
        }
        if (targetLeadId) {
            await supabase.from('leads').update({ bot_status: 'paused' }).eq('id', targetLeadId).eq('company_id', companyId);
        }

        // 2. Notifica o Cliente via Gateway usando a instância correta da conversa (multi-instância seguro)
        const sessionId = preferredSessionId || await getSessionId(companyId);
        if (sessionId) {
            await whatsappGateway.sendText({
                sessionId,
                companyId,
                to: remoteJid,
                text: "Estou transferindo seu atendimento para um especialista humano. Um momento, por favor.",
                origin: 'ai'
            });
        }

        // 3. Envia Relatório para os Gestores (Se configurado)
        if (reportingPhones && Array.isArray(reportingPhones) && reportingPhones.length > 0) {
            const reportMsg = `🚨 *HANDOFF DE IA - RELATÓRIO*\n\n` +
                `*Motivo:* ${reason}\n` +
                `*Resumo da Conversa:* ${summary}\n` +
                `*Link do Chat:* /chat?jid=${remoteJid}`;

            for (const phone of reportingPhones) {
                const adminJid = `${phone.replace(/\D/g, '')}@s.whatsapp.net`;
                if (sessionId) {
                    await whatsappGateway.sendText({
                        sessionId,
                        companyId,
                        to: adminJid,
                        text: reportMsg,
                        origin: 'system'
                    }).catch(e => console.error("Erro ao enviar relatório:", e));
                }
            }
        }

        return { success: true, message: "Transferência realizada e relatório enviado. O atendimento humano assumiu." };

    } catch (e) {
        console.error("[TOOL] Erro no handoff:", e);
        return { success: false, error: e.message };
    }
};

/**
 * Ferramenta (NOVA): Consultar Disponibilidade da Agenda
 * Retorna os horários já OCUPADOS no dia solicitado para a IA não alucinar.
 */
export const checkAvailability = async (companyId, dateISO, timezone = 'America/Sao_Paulo') => {
    try {
        const safeDate = new Date(dateISO);
        if (!dateISO || isNaN(safeDate.getTime())) {
            return { success: false, error: "Data inválida para checagem da agenda. Use o fomato ISO 8601 (ex: YYYY-MM-DD)." };
        }

        let safeTz = 'America/Sao_Paulo';
        try {
            if (timezone && typeof timezone === 'string') {
                new Intl.DateTimeFormat('en-US', { timeZone: timezone });
                safeTz = timezone;
            }
        } catch {}

        const dateOnly = String(dateISO).slice(0, 10);
        // Calcula início e fim do dia com folga de fuso (+/-14h) e filtra pelo dia local exato no fuso configurado
        const probeStart = new Date(`${dateOnly}T00:00:00Z`);
        const queryStart = new Date(probeStart.getTime() - 14 * 3600_000);
        const queryEnd = new Date(probeStart.getTime() + 38 * 3600_000);

        const { data, error } = await supabase
            .from('appointments')
            .select('start_time, end_time, title')
            .eq('company_id', companyId)
            .eq('status', 'confirmed') // Só pega os confirmados
            .gte('start_time', queryStart.toISOString())
            .lte('start_time', queryEnd.toISOString())
            .order('start_time', { ascending: true });

        if (error) throw error;

        const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: safeTz, year: 'numeric', month: '2-digit', day: '2-digit' });
        const dayAppointments = (data || []).filter(app => dayFormatter.format(new Date(app.start_time)) === dateOnly);

        if (dayAppointments.length === 0) {
            return { success: true, message: "A agenda está TOTALMENTE LIVRE neste dia. Você pode oferecer qualquer horário comercial (ex: 09h às 18h)." };
        }

        const occupiedSlots = dayAppointments.map(app => ({
            inicio: new Date(app.start_time).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: safeTz }),
            fim: new Date(app.end_time).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: safeTz })
        }));

        return { 
            success: true, 
            message: `ATENÇÃO: A agenda possui os seguintes horários OCUPADOS neste dia (${safeTz}). Você DEVE oferecer horários diferentes destes.`,
            occupied_slots: occupiedSlots
        };

    } catch (e) {
        console.error("[TOOL] Erro ao checar agenda:", e);
        return { success: false, error: "Falha ao consultar o banco de dados da agenda." };
    }
};
