import { downloadMediaMessage } from 'baileys';
import { createClient } from '@supabase/supabase-js';
import axios from 'axios';
import pino from 'pino';
import { Logger } from '../../../utils/logger.js';
import { handleMediaUpload } from '../handlers/mediaHandler.js';
import { transcribeAudio } from '../../ai/transcriber.js';
import { aiStateStore } from '../../ai/aiStateStore.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
    auth: { persistSession: false }
});

const silentLogger = pino({ level: 'silent' });

// =============================================================================
// TIMEOUTS DE OPERAÇÕES PESADAS
// =============================================================================
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;  // 60s para download + upload ao Supabase Storage
const TRANSCRIPTION_TIMEOUT_MS  = 45_000;  // 45s para chamada à IA de transcrição

const withTimeout = (promise, ms, fallback = null) => {
    let timer;
    return Promise.race([
        promise,
        new Promise(resolve => {
            timer = setTimeout(() => resolve(fallback), ms);
            if (typeof timer.unref === 'function') timer.unref();
        })
    ]).finally(() => clearTimeout(timer));
};

class MediaPipeline {
    /**
     * PISTA 1 (HOT PATH DE ÁUDIO):
     * Descriptografa o áudio direto do WhatsApp em RAM, transcreve com Gemini e grava
     * imediatamente no Redis (`ai:transcript:{msgId}`) — ZERO dependência de Supabase Storage/DB!
     */
    async transcribeAudioDirectToRedis(msgId, unwrapped, companyId, sock = null) {
        if (!msgId || !unwrapped) return null;
        await aiStateStore.markTranscriptPending(msgId);

        try {
            const audioMsg = unwrapped.message?.audioMessage || unwrapped.message?.pttMessage;
            const mimeType = (audioMsg?.mimetype || 'audio/ogg').split(';')[0].trim();
            const ctx = sock?.updateMediaMessage
                ? { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }
                : undefined;

            const audioBuffer = await withTimeout(
                downloadMediaMessage(
                    unwrapped,
                    'buffer',
                    {
                        options: {
                            headers: {
                                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                                'Referer': 'https://web.whatsapp.com/',
                                'Origin': 'https://web.whatsapp.com/'
                            },
                            timeout: 25000
                        }
                    },
                    ctx
                ),
                30_000
            );

            if (!audioBuffer || !Buffer.isBuffer(audioBuffer)) {
                await aiStateStore.setTranscript(msgId, null);
                return null;
            }

            const transcriptionText = await withTimeout(
                transcribeAudio(audioBuffer, mimeType, companyId),
                TRANSCRIPTION_TIMEOUT_MS
            );

            await aiStateStore.setTranscript(msgId, transcriptionText || null);

            // Espelho assíncrono (Pista 2): atualiza transcription na tabela `messages` se já existir
            if (transcriptionText) {
                supabase.from('messages')
                    .update({ transcription: transcriptionText })
                    .eq('whatsapp_id', msgId)
                    .eq('company_id', companyId)
                    .then(() => {})
                    .catch(() => {});
            }

            return transcriptionText || null;
        } catch (err) {
            await aiStateStore.setTranscript(msgId, null);
            Logger.error('baileys', `[PIPELINE] Erro na transcrição direta ${msgId}`, { error: err.message }, companyId);
            return null;
        }
    }

    /**
     * PISTA 2 (ESPELHO VISUAL):
     * Processa download + upload para Supabase Storage para exibição no frontend.
     * Se for áudio e ainda não foi transcrito no Redis, dispara fallback de transcrição.
     */
    async processMedia(msgId, unwrapped, type, companyId, isRealtime, downloadMedia, sock = null) {
        let mediaUrl = null;
        
        try {
            if (isRealtime || downloadMedia) {
                mediaUrl = await withTimeout(
                    handleMediaUpload(unwrapped, companyId, sock),
                    MEDIA_DOWNLOAD_TIMEOUT_MS
                );
                
                if (!mediaUrl) {
                    Logger.error('baileys', `[PIPELINE] Timeout no download de mídia (msg ${msgId})`, {}, companyId);
                }
            }

            // Fallback de transcrição apenas se a Pista 1 ainda não tiver gravado no Redis
            if (isRealtime && mediaUrl && (type === 'audioMessage' || type === 'pttMessage')) {
                const existing = await aiStateStore.getTranscript(msgId);
                const pending = await aiStateStore.isTranscriptPending(msgId);
                if (!existing && !pending) {
                    this._transcribeFromUrlAndSave(mediaUrl, msgId, companyId);
                }
            }

        } catch (error) {
            Logger.error('baileys', `[PIPELINE] Falha crítica ao processar mídia (msg ${msgId})`, { error: error.message }, companyId);
        }

        return mediaUrl;
    }

    /**
     * Fallback: baixa do Storage e transcreve (usado apenas se transcribeAudioDirectToRedis não rodou).
     */
    _transcribeFromUrlAndSave(mediaUrl, msgId, companyId) {
        withTimeout(
            axios.get(mediaUrl, { responseType: 'arraybuffer', timeout: 20000 })
                .then(response => transcribeAudio(Buffer.from(response.data), 'audio/ogg', companyId)),
            TRANSCRIPTION_TIMEOUT_MS
        ).then(async (transcriptionText) => {
            if (transcriptionText) {
                await aiStateStore.setTranscript(msgId, transcriptionText);
                supabase.from('messages')
                    .update({ transcription: transcriptionText })
                    .eq('whatsapp_id', msgId)
                    .eq('company_id', companyId)
                    .then(() => {})
                    .catch(err => Logger.error('baileys', `[PIPELINE] Falha ao salvar transcrição ${msgId}`, { error: err.message }, companyId));
            }
        }).catch(err => {
            Logger.error('baileys', `[PIPELINE] Erro isolado na transcrição ${msgId}`, { error: err.message }, companyId);
        });
    }
}

export const mediaPipeline = new MediaPipeline();
