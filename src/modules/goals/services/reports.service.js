'use strict';

const {
  ReportError,
  parseQuery,
  buildReport,
  toCsv
} = require('./reports-domain');
const {
  assert
} = require('./reports.policy');
const MAX_BYTES = 8 * 1024 * 1024;
function createReportsService(repository) {
  if (typeof repository?.loadAuthorizedContext !== 'function') throw TypeError('Trusted report repository required');
  async function report(actor, raw, exporting) {
    assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required.');
    const q = parseQuery(raw),
      c = await repository.loadAuthorizedContext(actor, {
        exporting
      }),
      r = buildReport(c, q);
    assert(Buffer.byteLength(JSON.stringify(r), 'utf8') <= MAX_BYTES, 409, 'INCOMPLETE', 'Complete report exceeds response capacity.');
    return r;
  }
  return {
    get: (actor, q) => report(actor, q, false),
    async exportCsv(actor, q) {
      const r = await report(actor, q, true),
        csv = toCsv(r);
      assert(Buffer.byteLength(csv, 'utf8') <= MAX_BYTES, 409, 'INCOMPLETE', 'Complete export exceeds response capacity.');
      return {
        csv,
        asOf: r.asOf
      };
    }
  };
}
module.exports = {
  createReportsService,
  MAX_BYTES
};
