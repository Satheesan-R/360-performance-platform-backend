'use strict';
function registerVerificationRoutes(router, authenticate, controller) {
  router.get('/verification', authenticate, controller.list);
  router.post('/objectives/:goalId/key-results/:krId/check-ins/:checkInId/decision', authenticate, controller.decide);
  return router;
}
module.exports = { registerVerificationRoutes };
