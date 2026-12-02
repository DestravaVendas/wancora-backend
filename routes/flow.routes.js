import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import {
    listFlows,
    getFlowById,
    createFlow,
    updateFlow,
    deleteFlow,
    setFlowStatus,
    rollbackFlowVersion,
    enrollLeads,
    dryRunFlow,
    listFlowRuns,
    listSalesPools,
    createSalesPool,
    updateSalesPool,
    deleteSalesPool
} from '../controllers/flowController.js';

const router = express.Router();

router.use(requireAuth);

// Pools de Vendas (Round-Robin) — declarados ANTES de /:id
router.get('/sales-pools', listSalesPools);
router.post('/sales-pools', createSalesPool);
router.put('/sales-pools/:poolId', updateSalesPool);
router.delete('/sales-pools/:poolId', deleteSalesPool);

// Fluxos de Campanha
router.get('/', listFlows);
router.post('/', createFlow);
router.get('/:id', getFlowById);
router.put('/:id', updateFlow);
router.delete('/:id', deleteFlow);
router.post('/:id/status', setFlowStatus);
router.post('/:id/rollback', rollbackFlowVersion);
router.post('/:id/enroll', enrollLeads);
router.post('/:id/dry-run', dryRunFlow);
router.get('/:id/runs', listFlowRuns);

export default router;
