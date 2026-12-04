// Register only reads on the existing mounted Goal router.
function registerPlanReads(router, authenticate, controller) {
  if (typeof authenticate !== 'function') throw new TypeError('Authentication middleware required');
  router.get('/plans', authenticate, controller.list);
  router.get('/plans/:planId', authenticate, controller.detail);
  return router;
}

function registerPlanCreate(router, authenticate, controller) {
  if (typeof authenticate !== 'function' || typeof controller !== 'function') {
    throw new TypeError('Authentication and controller required');
  }
  router.post('/plans', authenticate, controller);
  return router;
}

module.exports = { registerPlanReads, registerPlanCreate };
