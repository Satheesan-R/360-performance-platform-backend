'use strict';

const {
  ReportError
} = require('../services/reports-domain');
function createReportsController(service, actorFromRequest) {
  if (typeof actorFromRequest !== 'function' || typeof service?.get !== 'function' || typeof service?.exportCsv !== 'function') throw TypeError('Trusted report service and identity adapter required');
  const wrap = fn => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      await fn(await actorFromRequest(req), req, res);
    } catch (e) {
      const status = e.statusCode || e.status;
      if (!status) return next(e);
      return res.status(status).json({
        success: false,
        code: typeof e.code === 'string' ? e.code : 'UNAVAILABLE',
        message: status >= 500 ? 'Report prerequisites unavailable.' : e.message
      });
    }
  };
  return {
    get: wrap(async (a, q, r) => r.json({
      success: true,
      data: await service.get(a, q.query)
    })),
    exportCsv: wrap(async (a, q, r) => {
      const {
        csv,
        asOf
      } = await service.exportCsv(a, q.query);
      r.set('Content-Disposition', 'attachment; filename="goal-progress-report.csv"');
      r.set('X-Content-Type-Options', 'nosniff');
      r.set('X-Report-As-Of', asOf);
      r.type('text/csv; charset=utf-8').send(csv);
    })
  };
}
module.exports = {
  createReportsController
};
