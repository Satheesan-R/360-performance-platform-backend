const { buildOverview, OverviewError } = require('../services/overview.service');

function makeOverviewController({ resolveActor, readAuthorizedSnapshot, validatePlanId }) {
  if ([resolveActor, readAuthorizedSnapshot, validatePlanId].some((fn) => typeof fn !== 'function')) {
    throw new TypeError('Overview dependencies required');
  }
  return async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const actor = await resolveActor(req);
      if (!actor || typeof actor.employeeId !== 'string' || !actor.employeeId.trim()) {
        throw new OverviewError(403, 'Employee identity unavailable');
      }
      const raw = req.query?.planId;
      let planId = null;
      if (raw !== undefined) {
        if (typeof raw !== 'string' || !validatePlanId(raw)) throw new OverviewError(400, 'Invalid Plan selection');
        planId = raw.toLowerCase();
      }
      const snapshot = await readAuthorizedSnapshot(actor, planId);
      const data = buildOverview({ employeeId: actor.employeeId, planId, snapshot });
      return res.status(200).json({ success: true, data });
    } catch (error) { return next(error); }
  };
}

module.exports = { makeOverviewController };
