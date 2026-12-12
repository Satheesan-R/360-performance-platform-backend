'use strict';

function registerAggregationRoutes(router, authenticate, controller) {
  if (typeof authenticate !== 'function' || !controller?.get || !controller?.save) throw new TypeError('Authenticated aggregation routes required');
  router.get('/objectives/:goalId/aggregation', authenticate, controller.get);
  router.put('/objectives/:goalId/aggregation', authenticate, controller.save);
  return router;
}
module.exports = {
  registerAggregationRoutes
};
