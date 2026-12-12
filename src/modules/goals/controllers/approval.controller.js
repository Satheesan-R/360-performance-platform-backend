'use strict';
function createController(service, actorFromRequest = req => req.user) {
  const wrap = operation => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try { return res.status(200).json({ success: true, data: await operation(req, actorFromRequest(req)) }); }
    catch (error) {
      const status = error.statusCode || error.status;
      if (!status) return next(error);
      const code = error.code || (status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE');
      return res.status(status).json({ success: false, code,
        message: status >= 500 ? 'Approval service is unavailable' : error.message });
    }
  };
  return { list: wrap((req, actor) => service.list(actor, req.query)),
    mutate: action => wrap((req, actor) => service.mutate(actor, req.params.goalId, action, req.body, req.params.submissionId)) };
}
module.exports = { createController };
