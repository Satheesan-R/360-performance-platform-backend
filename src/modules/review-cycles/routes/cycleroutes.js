const express = require('express');
const service = require('../services/cycleservice');
const tasks = require('../services/reviewtasks');
const { publishCycle } = require('../services/cyclepublication');
const { authenticate, allowRoles } = require('../../../middleware/auth');

const router = express.Router();
router.use(authenticate);

router.post('/', allowRoles('hr'), async (req, res, next) => {
  try { res.status(201).json({ cycle: await service.createCycle(req.body, req.user.id) }); }
  catch (error) { next(error); }
});

router.get('/', allowRoles('hr', 'admin'), async (req, res, next) => {
  try { res.json(await service.listCycles(req.query)); }
  catch (error) { next(error); }
});

router.get('/tasks', async (req, res, next) => {
  try { res.json(await tasks.listTasks(req.user.id, req.query)); }
  catch (error) { next(error); }
});

router.get('/tasks/:reviewId/:taskId', async (req, res, next) => {
  try { res.json(await tasks.getTask(req.user.id, req.params.reviewId, req.params.taskId)); }
  catch (error) { next(error); }
});

router.patch('/tasks/:reviewId/:taskId', async (req, res, next) => {
  try { res.json(await tasks.saveTask(req.user.id, req.params.reviewId, req.params.taskId, req.body)); }
  catch (error) { next(error); }
});

router.post('/:id/publish', allowRoles('hr'), async (req, res, next) => {
  try { res.json({ cycle: await publishCycle(req.params.id, req.body?.version, req.user.id) }); }
  catch (error) { next(error); }
});

router.patch('/:id', allowRoles('hr'), async (req, res, next) => {
  try { res.json({ cycle: await service.updateCycle(req.params.id, req.body, req.user.id) }); }
  catch (error) { next(error); }
});

router.patch('/:id/results/:reviewId/:taskId', allowRoles('hr'), async (req, res, next) => {
  try { res.json(await tasks.reassignTask(await service.getCycle(req.params.id), req.params.reviewId, req.params.taskId, req.user.id, req.body)); }
  catch (error) { next(error); }
});

router.get('/:id/results', allowRoles('hr', 'admin'), async (req, res, next) => {
  try { res.json(await tasks.listResults(await service.getCycle(req.params.id), req.query)); }
  catch (error) { next(error); }
});

router.get('/:id', allowRoles('hr', 'admin'), async (req, res, next) => {
  try { res.json({ cycle: await service.getCycle(req.params.id) }); }
  catch (error) { next(error); }
});

module.exports = router;
