import { z } from 'zod';

// =============================================================================
// WANCORA FLOW ENGINE — SCHEMAS ZOD & VALIDADOR DE INTEGRIDADE DE GRAFO
// =============================================================================

export const FLOW_NODE_TYPES = [
    'trigger',
    'schedule_window',
    'dispatch_message',
    'wait_delay',
    'ai_agent',
    'condition_router',
    'drive_catalog',
    'multi_links',
    'schedule_meeting',
    'crm_action',
    'sales_round_robin',
    'stop_and_alert',
    'ab_split',
    'human_handoff',
    'webhook_http',
    'sticky_note'
];

export const FlowNodeTypeEnum = z.enum(FLOW_NODE_TYPES);

export const FlowNodeSchema = z.object({
    id: z.string().min(1).max(100),
    type: FlowNodeTypeEnum,
    position: z.object({
        x: z.number(),
        y: z.number()
    }),
    data: z.record(z.string(), z.unknown()).default({})
}).passthrough();

export const FlowEdgeSchema = z.object({
    id: z.string().min(1).max(150),
    source: z.string().min(1),
    target: z.string().min(1),
    sourceHandle: z.string().nullable().optional(),
    targetHandle: z.string().nullable().optional(),
    label: z.string().optional(),
    animated: z.boolean().optional()
}).passthrough();

export const AntiBanBaseSchema = z.object({
    min_delay_seconds: z.number().int().min(5).max(300).default(15),
    max_delay_seconds: z.number().int().min(5).max(600).default(45),
    daily_limit: z.number().int().min(1).max(5000).default(200),
    warmup_enabled: z.boolean().default(false)
});

export const AntiBanConfigSchema = AntiBanBaseSchema.refine(d => d.max_delay_seconds >= d.min_delay_seconds, {
    message: 'max_delay_seconds deve ser maior ou igual a min_delay_seconds'
});

export const CampaignFlowCreateSchema = z.object({
    name: z.string().min(2, 'Nome da campanha precisa de ao menos 2 caracteres').max(140),
    description: z.string().max(1000).optional().nullable(),
    objective: z.string().max(1000).optional().nullable(),
    session_id: z.string().optional().nullable(),
    status: z.enum(['draft', 'active', 'paused', 'stopped', 'archived']).optional().default('draft'),
    nodes: z.array(FlowNodeSchema).default([]),
    edges: z.array(FlowEdgeSchema).default([]),
    viewport: z.object({
        x: z.number(),
        y: z.number(),
        zoom: z.number().min(0.1).max(4)
    }).optional(),
    anti_ban_config: AntiBanConfigSchema.optional(),
    orchestrator_enabled: z.boolean().optional().default(true),
    ai_active: z.boolean().optional().default(true),
    ai_materials: z.array(z.record(z.any())).optional().default([]),
    optout_config: z.record(z.any()).optional().default({})
});

export const CampaignFlowUpdateSchema = CampaignFlowCreateSchema.partial().extend({
    change_summary: z.string().max(500).optional(),
    skip_version_snapshot: z.boolean().optional().default(false)
});

export const EnrollLeadsSchema = z.object({
    lead_ids: z.array(z.string().uuid()).min(1).max(2000).optional(),
    target_tags: z.array(z.string().min(1)).optional(),
    stage_id: z.string().uuid().optional(),
    dry_run: z.boolean().optional().default(false)
});

export const SalesMemberSchema = z.object({
    name: z.string().min(2).max(120),
    phone: z.string().transform(v => v.replace(/\D/g, '')).refine(v => v.length >= 10 && v.length <= 15, {
        message: 'Telefone inválido. Use DDI + DDD + Número (ex: 5511999999999).'
    }),
    user_id: z.string().uuid().optional().nullable(),
    weight: z.number().int().min(1).max(10).optional().default(1),
    daily_limit: z.number().int().min(1).max(1000).optional().default(50),
    schedule_hours: z.object({
        enabled: z.boolean().default(false),
        start: z.string().default('08:00'),
        end: z.string().default('18:00'),
        days: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]),
        timezone: z.string().default('America/Sao_Paulo')
    }).optional(),
    is_active: z.boolean().optional().default(true)
});

export const SalesPoolCreateSchema = z.object({
    name: z.string().min(2).max(120),
    description: z.string().max(500).optional().nullable(),
    strategy: z.enum(['round_robin', 'weighted', 'least_assigned']).optional().default('round_robin'),
    dossier_template: z.string().max(2000).optional(),
    members: z.array(SalesMemberSchema).optional().default([])
});

export const OrchestratorPatchOpSchema = z.discriminatedUnion('op', [
    z.object({
        op: z.literal('update_node_data'),
        node_id: z.string().min(1),
        patch: z.record(z.string(), z.unknown())
    }),
    z.object({
        op: z.literal('add_node'),
        node: FlowNodeSchema
    }),
    z.object({
        op: z.literal('remove_node'),
        node_id: z.string().min(1)
    }),
    z.object({
        op: z.literal('add_edge'),
        edge: FlowEdgeSchema
    }),
    z.object({
        op: z.literal('remove_edge'),
        edge_id: z.string().min(1)
    }),
    z.object({
        op: z.literal('update_flow_status'),
        status: z.enum(['active', 'paused', 'stopped', 'draft'])
    }),
    z.object({
        op: z.literal('update_anti_ban'),
        anti_ban_config: AntiBanBaseSchema.partial()
    })
]);

export const OrchestratorPatchListSchema = z.array(OrchestratorPatchOpSchema).min(1).max(30);

/**
 * Valida integridade estrutural de um grafo de campanha antes de publicar ou aplicar patch.
 * Retorna { valid: boolean, errors: string[], warnings: string[] }.
 */
export const validateFlowGraph = (nodes = [], edges = []) => {
    const errors = [];
    const warnings = [];

    const executableNodes = nodes.filter(n => n.type !== 'sticky_note');
    if (executableNodes.length === 0) {
        errors.push('O fluxo precisa de ao menos um nó executável.');
        return { valid: false, errors, warnings };
    }

    const triggers = executableNodes.filter(n => n.type === 'trigger');
    if (triggers.length === 0) {
        errors.push('O fluxo precisa de ao menos um nó Gatilho (trigger).');
    }

    const nodeIds = new Set(executableNodes.map(n => n.id));
    const nodeById = new Map(executableNodes.map(n => [n.id, n]));
    const outgoingByHandle = new Map();
    const adj = new Map();

    for (const e of edges) {
        if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) {
            errors.push(`Aresta "${e.id}" aponta para nó inexistente (${e.source} -> ${e.target}).`);
            continue;
        }
        if (e.source === e.target) {
            errors.push(`Nó "${e.source}" não pode conectar diretamente a si mesmo.`);
            continue;
        }
        const handleKey = `${e.source}::${e.sourceHandle || 'out'}`;
        if (outgoingByHandle.has(handleKey)) {
            errors.push(`Nó "${e.source}" (saída "${e.sourceHandle || 'out'}") possui múltiplas conexões simultâneas (fan-out não suportado). Conecte apenas 1 destino por saída.`);
        } else {
            outgoingByHandle.set(handleKey, e.target);
        }
        if (!adj.has(e.source)) adj.set(e.source, []);
        adj.get(e.source).push(e.target);
    }

    // Detecção de ciclo imediato (DFS) sem nó de espera (wait_delay / ai_agent)
    const WAIT_NODE_TYPES = new Set(['wait_delay', 'ai_agent']);
    const visited = new Set();
    const inStack = new Set();
    const stackPath = [];
    const hasTightCycle = (u) => {
        visited.add(u);
        inStack.add(u);
        stackPath.push(u);
        for (const v of (adj.get(u) || [])) {
            if (!visited.has(v)) {
                if (hasTightCycle(v)) return true;
            } else if (inStack.has(v)) {
                const cycleSlice = stackPath.slice(stackPath.indexOf(v));
                const hasWait = cycleSlice.some(id => WAIT_NODE_TYPES.has(nodeById.get(id)?.type));
                if (!hasWait) {
                    errors.push(`Ciclo infinito detectado (${cycleSlice.join(' -> ')} -> ${v}) sem nó de espera.`);
                    return true;
                }
            }
        }
        stackPath.pop();
        inStack.delete(u);
        return false;
    };
    for (const id of nodeIds) {
        if (!visited.has(id)) hasTightCycle(id);
    }

    // Valida telefones em nós stop_and_alert e sales_round_robin inline
    for (const n of executableNodes) {
        if (n.type === 'sales_round_robin') {
            const hasPool = Boolean(n.data?.pool_id);
            const inlinePhones = Array.isArray(n.data?.inline_members) ? n.data.inline_members : [];
            if (!hasPool && inlinePhones.length === 0) {
                warnings.push(`Nó "${n.data?.label || n.id}" (Fila de Vendas) não tem pool nem vendedores configurados.`);
            }
        }
        if (n.type === 'dispatch_message') {
            const blocks = Array.isArray(n.data?.blocks) ? n.data.blocks : [];
            if (blocks.length === 0 && !n.data?.content) {
                warnings.push(`Nó "${n.data?.label || n.id}" (Disparo) está sem conteúdo configurado.`);
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings
    };
};
