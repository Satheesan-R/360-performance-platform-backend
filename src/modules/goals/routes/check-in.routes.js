'use strict';
function registerCheckInRoutes(router, authenticate, controller) {
  router.get('/check-ins', authenticate, controller.list);
  router.post('/objectives/:goalId/key-results/:krId/check-ins', authenticate, controller.submit);
  return router;
}
module.exports = { registerCheckInRoutes };
