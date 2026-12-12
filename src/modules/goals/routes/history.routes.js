'use strict';

function registerHistoryRoutes(router, authenticate, controller) {
  if (typeof authenticate !== 'function' || !controller?.options || !controller?.history) throw TypeError('Authenticated history adapters required');
  router.get('/progress-history/options', authenticate, controller.options);
  router.get('/objectives/:goalId/progress-history', authenticate, controller.history);
  return router;
}
module.exports = {
  registerHistoryRoutes
};
