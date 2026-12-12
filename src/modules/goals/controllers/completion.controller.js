'use strict';

function createController(service) {
  const wrap = (fn, status = 200) => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      return res.status(status).json({
        success: true,
        data: await fn(req)
      });
    } catch (e) {
      const status = e.statusCode || e.status;
      if (!status) return next(e);
      return res.status(status).json({
        success: false,
        code: typeof e.code === 'string' ? e.code : 'UNAVAILABLE',
        message: status >= 500 ? e.code === 'UNCERTAIN_WRITE' ? 'Outcome uncertain; reload authorized completion history before retrying' : 'Completion prerequisites are unavailable' : e.message
      });
    }
  };
  return {
    list: wrap(r => service.list(r.user, r.query)),
    request: wrap(r => service.request(r.user, r.params.goalId, r.body), 201),
    decision: wrap(r => service.decide(r.user, r.params.goalId, r.params.requestId, r.body))
  };
}
module.exports = {
  createController
};
