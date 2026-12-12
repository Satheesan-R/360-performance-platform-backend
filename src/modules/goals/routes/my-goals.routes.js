'use strict';
function registerMyGoalsRoutes(router, { authenticate, controller }) {
  if (typeof router?.get !== 'function' || typeof authenticate !== 'function' || typeof controller?.list !== 'function') {
    throw new TypeError('Authenticated Goal router and personal controller required');
  }
  router.get('/my-goals', authenticate, controller.list);
  return router;
}
module.exports = { registerMyGoalsRoutes };
