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
const { registerKeyResultRoutes } = require('./key-results.routes');
const { createController } = require('../controllers/key-results.controller');
const { createKeyResultsService } = require('../services/key-results.service');
const { createKeyResultsRepository } = require('../services/key-results.repository');
// Static creation-options is registered above this parameter route.
registerKeyResultRoutes(router, { authenticate, controller: createController(
  createKeyResultsService({ repository: createKeyResultsRepository() }), req => req.user) });
const { registerAlignmentRoutes } = require('./alignment.routes');
const { createController: createAlignmentController } = require('../controllers/alignment.controller');
const { createAlignmentService } = require('../services/alignment.service');
const { createAlignmentRepository } = require('../services/alignment.repository');
registerAlignmentRoutes(router, { authenticate,
  controller: createAlignmentController(createAlignmentService(createAlignmentRepository())) });
const { registerMyGoalsRoutes } = require('./my-goals.routes');
const { createController: createMyGoalsController } = require('../controllers/my-goals.controller');
const { createMyGoalsService } = require('../services/my-goals.service');
const { createMyGoalsRepository } = require('../services/my-goals.repository');
registerMyGoalsRoutes(router, { authenticate,
  controller: createMyGoalsController(createMyGoalsService(createMyGoalsRepository())) });
const { registerApprovalRoutes } = require('./approval.routes');
const { createController: createApprovalController } = require('../controllers/approval.controller');
const { createApprovalService } = require('../services/approval.service');
const { createApprovalRepository } = require('../services/approval.repository');
registerApprovalRoutes(router, authenticate, createApprovalController(createApprovalService({ repository: createApprovalRepository() })));
const { registerCheckInRoutes } = require('./check-in.routes');
const { createCheckInController } = require('../controllers/check-in.controller');
const { createCheckInService } = require('../services/check-in.service');
const { createCheckInRepository } = require('../services/check-in.repository');
registerCheckInRoutes(router, authenticate, createCheckInController(createCheckInService({ repository: createCheckInRepository() })));
const { registerVerificationRoutes } = require('./verification.routes');
const { createVerificationController } = require('../controllers/verification.controller');
const { createVerificationService } = require('../services/verification.service');
const { createVerificationRepository } = require('../services/verification.repository');
registerVerificationRoutes(router, authenticate, createVerificationController(createVerificationService({ repository: createVerificationRepository() })));
const { registerAggregationRoutes } = require('./aggregation.routes');
const { createAggregationController } = require('../controllers/aggregation.controller');
const { createAggregationService } = require('../services/aggregation.service');
const { createAggregationRepository } = require('../services/aggregation.repository');
registerAggregationRoutes(router, authenticate, createAggregationController(createAggregationService({ repository: createAggregationRepository() })));
const { registerCompletionRoutes } = require('./completion.routes');
const { createController:completionController } = require('../controllers/completion.controller');
const { createCompletionService } = require('../services/completion.service');
const { createCompletionRepository } = require('../services/completion.repository');
registerCompletionRoutes(router,authenticate,completionController(createCompletionService({repository:createCompletionRepository()})));
require('./history.routes').registerHistoryRoutes(router, authenticate, require('../controllers/history.controller').createController(
  require('../services/history.service').createHistoryService(require('../services/history.repository').createHistoryRepository())));
require('./reports.routes').registerReportsRoutes(router, authenticate, require('../controllers/reports.controller').createReportsController(
  require('../services/reports.service').createReportsService(require('../services/reports.repository').createReportsRepository()),
  require('../services/reports.policy').actorFromRequest));
module.exports = router;
module.exports.registerOverviewRoute = registerOverviewRoute;
