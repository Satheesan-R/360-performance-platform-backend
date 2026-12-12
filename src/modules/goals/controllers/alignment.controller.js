'use strict';
function createController(service, actorFromRequest = req => req.user) {
  return {
    async get(req, res, next) {
      res.set('Cache-Control', 'private, no-store');
      try {
        const data = await service.get(actorFromRequest(req), req.query);
        return res.status(200).json({ success: true, data });
      } catch (error) {
        const status = error.statusCode || error.status;
        if (status) {
          const code = status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : error.code;
          // Safe, fixed messages for server and authorization errors.
          const message = status >= 500 ? (status === 503 ? 'Consistent Goal read context unavailable' : 'Goal hierarchy is inconsistent')
            : status === 403 ? 'Goal read scope unavailable' : error.message;
          return res.status(status).json({ success: false, code: code || 'ALIGNMENT_UNAVAILABLE', message });
        }
        return next(error);
      }
    },
  };
}
module.exports = { createController };
