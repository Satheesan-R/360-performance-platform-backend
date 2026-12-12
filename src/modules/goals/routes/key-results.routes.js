'use strict';
function registerKeyResultRoutes(router, { authenticate, controller }) {
  if (typeof authenticate !== 'function') throw new TypeError('Existing authentication required');
  router.get('/objectives/:goalId', authenticate, controller.get);
  router.post('/objectives/:goalId/key-results', authenticate, controller.add);
  router.patch('/objectives/:goalId/key-results/:krId', authenticate, controller.edit);
  return router;
}
module.exports = { registerKeyResultRoutes };
