// Register one read handler on the existing Goal router; no new Express router.
function registerObjectivesRead(router, authenticate, controller) {
  if (typeof authenticate !== 'function') throw new TypeError('Authentication middleware required');
  router.get('/objectives', authenticate, controller.list);
  return router;
}

module.exports = { registerObjectivesRead };
