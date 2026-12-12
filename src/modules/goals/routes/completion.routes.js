'use strict';

function registerCompletionRoutes(router, authenticate, controller) {
  if (typeof authenticate !== 'function' || !controller?.list || !controller?.request || !controller?.decision) throw TypeError('Authenticated completion routes required');
  router.get('/completion-requests', authenticate, controller.list);
  router.post('/objectives/:goalId/completion-requests', authenticate, controller.request);
  router.post('/objectives/:goalId/completion-requests/:requestId/decision', authenticate, controller.decision);
  return router;
}
module.exports = {
  registerCompletionRoutes
};
