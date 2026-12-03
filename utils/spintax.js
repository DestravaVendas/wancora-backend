/**
 * Parser Spintax 100% ESM nativo (sem dependência CJS incompatível com Node 22 ESM).
 * Protege variáveis {{...}} e suporta spintax aninhado, ex: {Oi {amigo|parceiro}|Olá}.
 */
export const resolveSpintax = (input) => {
    let text = String(input || '');
    if (!text.includes('{') || !text.includes('|')) return text;

    const placeholders = [];
    text = text.replace(/\{\{[^{}]+\}\}/g, (match) => {
        const idx = placeholders.push(match) - 1;
        return `__WANCORA_VAR_${idx}__`;
    });

    let safety = 0;
    const spinRegex = /\{([^{}]+)\}/g;
    while (spinRegex.test(text) && safety < 20) {
        spinRegex.lastIndex = 0;
        let replaced = false;
        text = text.replace(spinRegex, (full, inner) => {
            if (!inner.includes('|')) return full;
            replaced = true;
            const options = inner.split('|');
            return options[Math.floor(Math.random() * options.length)];
        });
        if (!replaced) break;
        safety++;
    }

    return text.replace(/__WANCORA_VAR_(\d+)__/g, (_, i) => placeholders[Number(i)] || '');
};

export default { unspin: resolveSpintax, resolveSpintax };
