const express = require('express');
const mongoose = require('mongoose');
const { authenticate } = require('../../../middleware/auth');
const { makeOverviewController } = require('../controllers/overview.controller');
const { resolveActor, readAuthorizedSnapshot } = require('../services/overviewqueries');
const { registerPlanReads, registerPlanCreate } = require('./plans.routes');
const { createPlansController } = require('../controllers/plans.controller');
const { createPlansService } = require('../services/plans.service');
const { createPlansRepository } = require('../services/plans.repository');
const { registerObjectivesRead } = require('./objectives.routes');
const { createObjectivesController } = require('../controllers/objectives.controller');
const { createObjectivesService } = require('../services/objectives.service');
const { createObjectivesRepository } = require('../services/objectives.repository');
const { registerCreateObjective } = require('./create-objective.routes');
const { createObjectiveController } = require('../controllers/create-objective.controller');
const { createObjectiveService } = require('../services/create-objective.service');
const { createObjectiveRepository } = require('../services/create-objective.repository');

function registerOverviewRoute(router, dependencies) {
  if (typeof dependencies.authenticate !== 'function' || typeof router?.get !== 'function') {
    throw new TypeError('Existing authenticated router required');
  }
  router.get('/overview', dependencies.authenticate, makeOverviewController(dependencies));
  return router;
}

// Restarted Goal router; the legacy CRUD router remains unmounted.
const router = registerOverviewRoute(express.Router(), {
  authenticate, resolveActor, readAuthorizedSnapshot, validatePlanId: mongoose.isObjectIdOrHexString,
});
const plansController = createPlansController({
  service: createPlansService(createPlansRepository()), resolveActor,
});
registerPlanReads(router, authenticate, plansController);
registerPlanCreate(router, authenticate, plansController.create);
registerCreateObjective(router, authenticate, createObjectiveController({
  service: createObjectiveService({ repository: createObjectiveRepository() }),
  // The creation adapter reloads identity/eligibility inside the write transaction.
  resolveActor: (req) => req.user,
}));
registerObjectivesRead(router, authenticate, createObjectivesController({
  service: createObjectivesService({ repository: createObjectivesRepository() }), resolveActor,
}));
module.exports = router;
module.exports.registerOverviewRoute = registerOverviewRoute;
