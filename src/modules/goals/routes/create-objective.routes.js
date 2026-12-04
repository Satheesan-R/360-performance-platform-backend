function registerCreateObjective(router, authenticate, controller) {
  if (typeof authenticate !== 'function') throw new TypeError('Authentication middleware required');
  router.get('/objectives/creation-options', authenticate, controller.options);
  router.post('/objectives', authenticate, controller.create);
  return router;
}
module.exports = { registerCreateObjective };
