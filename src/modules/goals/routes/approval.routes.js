'use strict';
function registerApprovalRoutes(router, authenticate, controller) {
  if (typeof router?.get !== 'function' || typeof router?.post !== 'function' || typeof authenticate !== 'function') throw new TypeError('Authenticated Goal router required');
  router.get('/approvals', authenticate, controller.list);
  const base = '/objectives/:goalId';
  router.post(base + '/approval/submissions', authenticate, controller.mutate('submit'));
  router.post(base + '/approval/submissions/:submissionId/decision', authenticate, controller.mutate('decide'));
  router.post(base + '/approval/submissions/:submissionId/withdraw', authenticate, controller.mutate('withdraw'));
  router.post(base + '/activate', authenticate, controller.mutate('activate'));
  return router;
}
module.exports = { registerApprovalRoutes };
