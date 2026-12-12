'use strict';
function createCheckInController(service) {
  const handle = (operation, status) => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try { return res.status(status).json({ success: true, data: await operation(req) }); }
    catch (error) {
      const status = error.statusCode || error.status;
      if (!status) return next(error);
      return res.status(status).json({ success: false,
        code: typeof error.code === 'string' ? error.code : status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE',
        message: status >= 500 ? error.code === 'UNCERTAIN_WRITE' ? 'Submission outcome is uncertain; inspect authorized history before submitting again' : 'Check-in service prerequisites are unavailable' : error.message });
    }
  };
  return { list: handle(req => service.list(req.user, req.query), 200),
    submit: handle(req => service.submit(req.user, req.params.goalId, req.params.krId, req.body), 201) };
}
module.exports = { createCheckInController };
