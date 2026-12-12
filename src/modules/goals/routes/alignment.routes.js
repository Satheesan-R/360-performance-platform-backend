'use strict';
function registerAlignmentRoutes(router, { authenticate, controller }) {
  if (typeof router?.get !== 'function' || typeof authenticate !== 'function' || typeof controller?.get !== 'function') {
    throw new TypeError('Authenticated Goal router and alignment controller required');
  }
  router.get('/alignment', authenticate, controller.get);
  return router;
}
module.exports = { registerAlignmentRoutes };
