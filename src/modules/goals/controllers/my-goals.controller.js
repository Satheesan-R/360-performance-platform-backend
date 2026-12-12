'use strict';
function createController(service, actorFromRequest = req => req.user) {
  return {
    async list(req, res, next) {
      res.set('Cache-Control', 'private, no-store');
      try {
        const data = await service.list(await actorFromRequest(req), req.query);
        return res.status(200).json({ success: true, data });
      } catch (error) {
        const status = error.statusCode || error.status;
        if (!status) return next(error);
        const code = status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : error.code || 'WORKSPACE_UNAVAILABLE';
        const message = status >= 500 ? (status === 503 ? 'Consistent Goal read context unavailable' : 'Personal Goal data unavailable')
          : status === 403 ? 'Personal workspace unavailable' : error.message;
        return res.status(status).json({ success: false, code, message });
      }
    },
  };
}
module.exports = { createController };
