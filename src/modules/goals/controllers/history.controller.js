'use strict';

function createController(service) {
  const wrap = fn => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      return res.json({
        success: true,
        data: await fn(req)
      });
    } catch (e) {
      const status = e.statusCode || e.status;
      if (!status) return next(e);
      return res.status(status).json({
        success: false,
        code: typeof e.code === 'string' ? e.code : 'HISTORY_UNAVAILABLE',
        message: status >= 500 ? 'History prerequisites unavailable' : e.message
      });
    }
  };
  return {
    options: wrap(r => service.options(r.user)),
    history: wrap(r => service.history(r.user, r.params.goalId, r.query))
  };
}
module.exports = {
  createController
};
