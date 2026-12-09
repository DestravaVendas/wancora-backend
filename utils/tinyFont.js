// =============================================================================
// 🔤 TINY FONT UNICODE UNIVERSAL (Backend ESM — Espelho de utils/tinyFont.ts)
// =============================================================================

const TINY_MAP = {
    A: 'ᴬ', B: 'ᴮ', C: 'ᶜ', D: 'ᴰ', E: 'ᴱ', F: 'ᶠ', G: 'ᴳ', H: 'ᴴ', I: 'ᴵ',
    J: 'ᴶ', K: 'ᴷ', L: 'ᴸ', M: 'ᴹ', N: 'ᴺ', O: 'ᴼ', P: 'ᴾ', Q: 'ᑫ', R: 'ᴿ',
    S: 'ˢ', T: 'ᵀ', U: 'ᵁ', V: 'ⱽ', W: 'ᵂ', X: 'ˣ', Y: 'ʸ', Z: 'ᶻ',
    a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ᶦ',
    j: 'ʲ', k: 'ᵏ', l: 'ˡ', m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', q: 'ᑫ', r: 'ʳ',
    s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
    '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
    '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
    '(': '⁽', ')': '⁾', '+': '⁺', '-': '⁻', '=': '⁼'
};

export const TINY_INSTRUCTION_MAX_LEN = 55;

export const toTinyFont = (input) => {
    if (!input) return '';
    const normalized = String(input)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');

    let out = '';
    for (const ch of normalized) {
        out += TINY_MAP[ch] ?? ch;
    }
    return out;
};

export const formatTinyInstruction = (instruction, maxLen = TINY_INSTRUCTION_MAX_LEN) => {
    const normalized = String(instruction || '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
    const clean = Array.from(normalized).slice(0, maxLen).join('');
    if (!clean) return '';
    return `*${toTinyFont(clean)}*`;
};
