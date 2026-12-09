
import ffmpeg from 'fluent-ffmpeg';
import axios from 'axios';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { promisify } from 'util';
import { assertSafeExternalUrlWithDns } from './urlGuard.js';

const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const unlink = promisify(fs.unlink);
const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25MB anti-OOM
const FFMPEG_TIMEOUT_MS = 45000;
const FFPROBE_TIMEOUT_MS = 10000;

/**
 * Converte áudio para OGG/Opus, gera Waveform e extrai Duração.
 * @param {string} url - URL do áudio
 * @returns {Promise<{ buffer: Buffer, waveform: number[], duration: number }>}
 */
export const convertAudioToOpus = async (url) => {
    await assertSafeExternalUrlWithDns(url);
    const tempId = crypto.randomUUID();
    const inputPath = path.join(os.tmpdir(), `input_${tempId}`);
    const outputPath = path.join(os.tmpdir(), `output_${tempId}.ogg`);

    try {
        // 1. Download (com proteção anti-SSRF + DNS, sem redirects, timeout e limite de tamanho)
        const response = await axios({
            method: 'GET',
            url: url,
            responseType: 'arraybuffer',
            timeout: 20000,
            maxRedirects: 0,
            maxContentLength: MAX_AUDIO_BYTES,
            maxBodyLength: MAX_AUDIO_BYTES
        });

        await writeFile(inputPath, response.data);

        // 2. Conversão FFmpeg (Strict PTT Settings + timeout de 45s anti-hang)
        await new Promise((resolve, reject) => {
            let settled = false;
            const cmd = ffmpeg(inputPath)
                .toFormat('ogg')
                .audioCodec('libopus')
                .audioBitrate('64k') // Bitrate fixo ideal para voz
                .audioChannels(1)    // CRÍTICO: Mono é obrigatório para PTT visual
                .audioFrequency(16000) // 16kHz (Wideband)
                .outputOptions([
                    '-avoid_negative_ts make_zero',
                    '-map_metadata -1', // Remove metadados que atrapalham o WA
                    '-application voip' // Otimiza compressão para voz
                ])
                .on('end', () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    resolve();
                })
                .on('error', (err) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                });

            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { cmd.kill('SIGKILL'); } catch {}
                reject(new Error('FFmpeg timeout após 45s'));
            }, FFMPEG_TIMEOUT_MS);

            cmd.save(outputPath);
        });

        // 3. Extrair Duração Real (Metadado Crítico para Waveform + timeout 10s)
        const duration = await new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                resolve(0);
            }, FFPROBE_TIMEOUT_MS);

            ffmpeg.ffprobe(outputPath, (err, metadata) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err || !metadata || !metadata.format || !metadata.format.duration) {
                    resolve(0);
                } else {
                    resolve(Math.ceil(metadata.format.duration));
                }
            });
        });

        const audioBuffer = await readFile(outputPath);

        // Fallback de duração se o ffprobe retornou 0 (baseado em bitrate 64k)
        const finalDuration = duration > 0 ? duration : Math.ceil((audioBuffer.length * 8) / 64000);

        // 4. Gerar Waveform (Padrão WhatsApp: 64 samples)
        const waveform = generateFakeWaveform();

        return { buffer: audioBuffer, waveform, duration: finalDuration };

    } catch (err) {
        console.error('[CONVERTER] Erro:', err.message);
        throw err;
    } finally {
        await cleanup(inputPath, outputPath);
    }
};

// Gera um padrão visual de onda sonora para o WhatsApp (64 samples)
// Retorna array de inteiros (0-100)
const generateFakeWaveform = () => {
    const length = 64; 
    const waveform = new Array(length);
    for (let i = 0; i < length; i++) {
        // Simula picos de voz: valores aleatórios mas com "corpo" (mínimo 10)
        // O WhatsApp espera bytes (0-255), mas visualmente 0-100 funciona bem
        const val = Math.floor(Math.random() * 80) + 10;
        waveform[i] = val;
    }
    return waveform; 
};

const cleanup = async (inPath, outPath) => {
    try {
        if (fs.existsSync(inPath)) await unlink(inPath);
        if (fs.existsSync(outPath)) await unlink(outPath);
    } catch (e) {}
};
