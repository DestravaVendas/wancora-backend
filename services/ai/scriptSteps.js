// =============================================================================
// 🤖 SCRIPT STEPS — Motor Híbrido (IA Orquestradora + Bot Executor de Etapas)
// =============================================================================
// A IA SEMPRE analisa o contexto real da conversa e decide o próximo passo.
// Quando uma etapa oficial do script encaixa exatamente no contexto, a IA pode
// retornar [BOT_STEP: ID] (sozinho ou com uma frase curta de conexão antes).
// O Bot local expande [BOT_STEP: ID] para o texto exato do script (com [SPLIT]
// e variáveis), economizando ~75-85% dos tokens de saída e garantindo 100% de
// fidelidade ao texto oficial. O texto expandido é gravado no histórico da IA.
// =============================================================================

const getTimeGreeting = (timezone = 'America/Sao_Paulo') => {
    try {
        const h = parseInt(
            new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hour12: false }).format(new Date()),
            10
        );
        const h24 = h === 24 ? 0 : h;
        if (h24 >= 5 && h24 < 12) return 'Bom dia';
        if (h24 >= 12 && h24 < 18) return 'Boa tarde';
        return 'Boa noite';
    } catch {
        return 'Olá';
    }
};

/**
 * Extrai etapas nomeadas do agent.flow_config (suporta tanto array estruturado
 * `flow_config.script_steps` quanto parsing inteligente do `conditional_script`).
 * Retorna Map<string, { id: string, summary: string, text: string }>
 */
export const extractScriptSteps = (agent) => {
    const steps = new Map();
    const f = agent?.flow_config || {};

    // 1. Etapas estruturadas explícitas (se configuradas)
    if (Array.isArray(f.script_steps)) {
        for (const item of f.script_steps) {
            if (!item?.id || !item?.text) continue;
            const id = String(item.id).trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
            steps.set(id, {
                id,
                summary: String(item.summary || item.label || id).trim(),
                text: String(item.text).trim()
            });
        }
    }

    const rawScript = String(f.conditional_script || '').trim();
    if (!rawScript) return steps;

    // 2. Blocos explícitos no formato [STEP: ID] ... [/STEP]
    const explicitRegex = /\[STEP:\s*([A-Z0-9_]+)\]([\s\S]*?)\[\/STEP\]/gi;
    let m;
    while ((m = explicitRegex.exec(rawScript)) !== null) {
        const id = m[1].toUpperCase();
        const body = m[2].trim();
        if (body && !steps.has(id)) {
            steps.set(id, {
                id,
                summary: body.replace(/\s+/g, ' ').slice(0, 90),
                text: body
            });
        }
    }

    // 3. Parsing inteligente de seções naturais do conditional_script (compatível com scripts existentes)
    const addIfFound = (id, summary, regex) => {
        if (steps.has(id)) return;
        const match = rawScript.match(regex);
        if (match && match[1]) {
            const clean = match[1]
                .replace(/\[aguard[\s\S]*?\]/gi, '')
                .replace(/\[enviar?\]/gi, '[SPLIT]')
                .replace(/\[se\s+[\s\S]*$/i, '')
                .replace(/-{3,}[\s\S]*$/, '')
                .trim();
            if (clean.length >= 15) {
                steps.set(id, { id, summary, text: clean });
            }
        }
    };

    // Abertura pós-resposta inicial do contato
    addIfFound(
        'ABERTURA',
        'Abertura padrão pós-resposta (tentei ligar + janela de oportunidades + pedido de ligação de 2 minutos)',
        /(?:Quando o contato responder|Respondeu)\s*:\s*([\s\S]*?)(?:\[Aguardar|-{4,}|$)/i
    );

    // Resumo do nosso trabalho (quando o contato pergunta sobre o que se trata)
    addIfFound(
        'RESUMO_TRABALHO',
        'Resumo objetivo do nosso trabalho + site + pedido para falar com o responsável por 2 minutos',
        /Quando o contato pedir para resumir nosso trabalho[^\n]*:\s*([\s\S]*?)(?:\[Aguardar|-{4,}|$)/i
    );

    // Perguntas numeradas da sequência lógica (1ª..4ª)
    const qMatches = [
        { id: 'PERGUNTA_1', summary: '1ª pergunta de diagnóstico (meios de captação atuais)', rx: /1[ªº]\s*(?:pergunta\s*:)?\s*([^\n]+)/i },
        { id: 'PERGUNTA_2', summary: '2ª pergunta de diagnóstico (maiores dificuldades)', rx: /2[ªº]\s*(?:pergunta\s*:)?\s*([^\n]+)/i },
        { id: 'PERGUNTA_3', summary: '3ª pergunta de diagnóstico (objetivos e metas)', rx: /3[ªº]\s*(?:pergunta\s*:)?\s*([^\n]+)/i },
        { id: 'PERGUNTA_4', summary: '4ª pergunta de diagnóstico (nível de prioridade 0 a 10)', rx: /4[ªº]\s*(?:pergunta\s*:)?\s*([^\n]+)/i }
    ];
    for (const q of qMatches) {
        if (steps.has(q.id)) continue;
        const qm = rawScript.match(q.rx);
        if (qm && qm[1]?.trim().length >= 10) {
            steps.set(q.id, { id: q.id, summary: q.summary, text: qm[1].trim() });
        }
    }

    // Convite para reunião de diagnóstico
    addIfFound(
        'CONVITE_REUNIAO',
        'Convite para reunião de diagnóstico gratuito + Plano de Ação + hoje ou amanhã',
        /Convite(?:\s+para\s+a\s+reuni[aã]o)?\s*:\s*([\s\S]*?)(?:\[Aguardar|$)/i
    );

    return steps;
};

/**
 * Monta bloco compacto de instruções para o promptBuilder informando os comandos [BOT_STEP: ID]
 */
export const buildBotStepsPromptSection = (agent) => {
    const steps = extractScriptSteps(agent);
    if (steps.size === 0) return '';

    const catalogLines = Array.from(steps.values())
        .map(s => `- [BOT_STEP: ${s.id}] → ${s.summary}`)
        .join('\n');

    return `
[MOTOR HÍBRIDO — IA ORQUESTRADORA + BOT EXECUTOR (ECONOMIA DE TOKENS)]
Você SEMPRE analisa a conversa em tempo real e decide a melhor resposta.
Quando uma etapa oficial do Script encaixar perfeitamente no momento atual, em vez de reescrever o texto inteiro, você pode comandar o Bot local usando a tag [BOT_STEP: ID] (sozinha ou precedida por uma frase curta de conexão personalizada, ex: "Perfeito, João! [SPLIT] [BOT_STEP: PERGUNTA_1]").
O sistema enviará o texto oficial exato daquela etapa (já com formatação e [SPLIT]) e registrará tudo no histórico.
Se houver objeção, dúvida específica, necessidade de adaptação ou conversa fora do padrão, NÃO use [BOT_STEP] — responda livremente de forma personalizada.

Comandos disponíveis:
${catalogLines}
`;
};

/**
 * Expande quaisquer ocorrências de [BOT_STEP: ID] na resposta gerada pela IA
 * aplicando substituição de variáveis do contato ({{nome}}, {{primeiro_nome}}, {{empresa}}, {{saudacao}}).
 */
export const expandBotStepCommands = (replyText, agent, context = {}) => {
    if (!replyText || !/\[BOT_STEP:\s*[A-Z0-9_]+\]/i.test(replyText)) {
        return { text: replyText, expandedSteps: [] };
    }

    const steps = extractScriptSteps(agent);
    const expandedSteps = [];

    const fullName = String(context.leadName || '').trim();
    const firstName = fullName ? fullName.split(/\s+/)[0] : '';
    const companyName = String(context.companyName || '').trim() || 'sua empresa';
    const greeting = getTimeGreeting(agent?.flow_config?.business_hours?.timezone || 'America/Sao_Paulo');

    const applyVars = (tpl) => tpl
        .replace(/\{\{\s*primeiro_nome\s*\}\}/gi, firstName || 'tudo bem')
        .replace(/\{\{\s*nome\s*\}\}/gi, fullName || firstName || '')
        .replace(/\[nome da empresa\]/gi, companyName)
        .replace(/\{\{\s*empresa\s*\}\}/gi, companyName)
        .replace(/\{\{\s*saudacao\s*\}\}/gi, greeting)
        .replace(/\{\{\s*saudacao_lower\s*\}\}/gi, greeting.toLowerCase());

    const expandedText = replyText.replace(/\[BOT_STEP:\s*([A-Z0-9_]+)\]/gi, (full, rawId) => {
        const id = String(rawId || '').toUpperCase();
        const step = steps.get(id);
        if (!step) return '';
        expandedSteps.push(id);
        return applyVars(step.text);
    }).replace(/\s*\[SPLIT\]\s*\[SPLIT\]\s*/gi, ' [SPLIT] ').trim();

    return { text: expandedText, expandedSteps };
};
