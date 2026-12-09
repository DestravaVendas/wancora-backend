import net from 'net';
import dns from 'dns/promises';

const BLOCKED_HOSTNAMES = new Set([
    'localhost',
    'metadata.google.internal',
    'metadata.goog',
    '169.254.169.254',
    '0.0.0.0',
    '::1'
]);

function isPrivateIPv4(ip) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 10) return true;                          // 10.0.0.0/8
    if (a === 127) return true;                         // 127.0.0.0/8 loopback
    if (a === 0) return true;                           // 0.0.0.0/8
    if (a === 169 && b === 254) return true;            // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16.0.0/12
    if (a === 192 && b === 168) return true;            // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true;  // 100.64.0.0/10 CGNAT
    return false;
}

function isPrivateIPv6(ip) {
    const normalized = ip.toLowerCase().split('%')[0]; // Remove zone ID se existir
    if (normalized === '::1' || normalized === '::' || normalized === '0:0:0:0:0:0:0:1' || normalized === '0:0:0:0:0:0:0:0') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // Unique local fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true; // Link-local fe80::/10 completo
    if (normalized.startsWith('ff')) return true; // Multicast ff00::/8
    // Bloqueia qualquer IPv4-mapped IPv6 (comprimido ::ffff:... ou expandido 0:0:0:0:0:ffff:...)
    if (normalized.startsWith('::ffff:') || /^0+:0+:0+:0+:0+:ffff:/.test(normalized)) return true;
    if (normalized.startsWith('64:ff9b::') || normalized.startsWith('0064:ff9b:')) return true; // NAT64
    return false;
}

/**
 * Valida se uma URL externa é segura contra SSRF (validação síncrona).
 * Bloqueia protocolos não-HTTP(S), localhost, metadados cloud e IPs privados.
 * @param {string} rawUrl
 * @returns {URL}
 */
export function assertSafeExternalUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        throw new Error('URL inválida ou vazia.');
    }

    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error('Formato de URL inválido.');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Protocolo não permitido: ${parsed.protocol}`);
    }

    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

    if (
        BLOCKED_HOSTNAMES.has(hostname) ||
        hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal')
    ) {
        throw new Error(`Host bloqueado por política anti-SSRF: ${hostname}`);
    }

    const ipVersion = net.isIP(hostname);
    if (ipVersion === 4 && isPrivateIPv4(hostname)) {
        throw new Error(`IP privado bloqueado por política anti-SSRF: ${hostname}`);
    }
    if (ipVersion === 6 && isPrivateIPv6(hostname)) {
        throw new Error(`IPv6 privado bloqueado por política anti-SSRF: ${hostname}`);
    }

    return parsed;
}

/**
 * Validação assíncrona anti-SSRF com resolução DNS real (previne DNS rebinding).
 * @param {string} rawUrl
 * @returns {Promise<URL>}
 */
export async function assertSafeExternalUrlWithDns(rawUrl) {
    const parsed = assertSafeExternalUrl(rawUrl);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

    if (net.isIP(hostname) === 0) {
        const records = await dns.lookup(hostname, { all: true });
        for (const rec of records) {
            if (rec.family === 4 && isPrivateIPv4(rec.address)) {
                throw new Error(`DNS resolveu para IPv4 privado (${rec.address}) — bloqueado por anti-SSRF.`);
            }
            if (rec.family === 6 && isPrivateIPv6(rec.address)) {
                throw new Error(`DNS resolveu para IPv6 privado (${rec.address}) — bloqueado por anti-SSRF.`);
            }
        }
    }
    return parsed;
}
