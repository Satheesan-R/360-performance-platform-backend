'use strict';

function createAggregationController(service) {
  const wrap = fn => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      return res.status(200).json({
        success: true,
        data: await fn(req)
      });
    } catch (e) {
      const status = e.statusCode || e.status;
      if (!status) return next(e);
      return res.status(status).json({
        success: false,
        code: typeof e.code === 'string' ? e.code : 'UNAVAILABLE',
        message: status >= 500 ? e.code === 'UNCERTAIN_WRITE' ? 'Outcome uncertain; reload authorized configuration before retrying' : 'Aggregation prerequisites are unavailable' : e.message
      });
    }
  };
  return {
    get: wrap(req => service.get(req.user, req.params.goalId)),
    save: wrap(req => service.save(req.user, req.params.goalId, req.body))
  };
}
module.exports = {
  createAggregationController
};
