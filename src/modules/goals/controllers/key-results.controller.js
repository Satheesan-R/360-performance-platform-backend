'use strict';
const { GoalError } = require('../services/key-result.validation');
function createController(service, actorFromRequest) {
  if (typeof actorFromRequest !== 'function') throw new TypeError('Trusted actor resolver required');
  const run = (operation, status) => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try { return res.status(status).json({ success: true, data: await operation(await actorFromRequest(req), req) }); }
    catch (error) {
      if (error instanceof GoalError) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      return next(error);
    }
  };
  return { get: run((actor, req) => service.get(actor, req.params.goalId), 200),
    add: run((actor, req) => service.add(actor, req.params.goalId, req.body), 201),
    edit: run((actor, req) => service.edit(actor, req.params.goalId, req.params.krId, req.body), 200) };
}
module.exports = { createController };
