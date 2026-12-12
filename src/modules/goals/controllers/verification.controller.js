'use strict';
function createVerificationController(service) {
  const wrap = fn => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try { return res.status(200).json({ success: true, data: await fn(req) }); }
    catch (error) {
      const status = error.statusCode || error.status;
      if (!status) return next(error);
      return res.status(status).json({ success: false, code: typeof error.code === 'string' ? error.code : status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE',
        message: status >= 500 ? error.code === 'UNCERTAIN_WRITE' ? 'Decision outcome is uncertain; inspect authorized history before retrying' : 'Verification service prerequisites are unavailable' : error.message });
    }
  };
  return { list: wrap(req => service.list(req.user, req.query)),
    decide: wrap(req => service.decide(req.user, req.params.goalId, req.params.krId, req.params.checkInId, req.body)) };
}
module.exports = { createVerificationController };
