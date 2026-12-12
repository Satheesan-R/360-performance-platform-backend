'use strict';

const {
    assert,
    parseQuery,
    project
  } = require('./history-domain'),
  cursor = require('./history-cursor');
function createHistoryService(repo) {
  assert(repo && typeof repo.options === 'function' && typeof repo.withReadContext === 'function', 500, 'ADAPTER_REQUIRED', 'Trusted history repository required');
  return {
    async options(actor) {
      assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required');
      return repo.options(actor);
    },
    async history(actor, goalId, raw = {}) {
      assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required');
      assert(typeof goalId === 'string' && /^[a-f0-9]{24}$/i.test(goalId), 400, 'INVALID_GOAL', 'Invalid Goal');
      const q = parseQuery(raw),
        filters = {
          category: q.category || null,
          from: q.from || null,
          to: q.to || null,
          limit: q.limit
        };
      return repo.withReadContext(actor, goalId, async c => {
        const bind = {
            ...c.binding,
            filters
          },
          decoded = q.cursor ? cursor.open(q.cursor) : null;
        if (decoded) assert(JSON.stringify(decoded.binding) === JSON.stringify(bind) && Number.isSafeInteger(decoded.highWater) && decoded.highWater <= c.highWater && Number.isSafeInteger(decoded.before) && decoded.before > 0 && decoded.before <= decoded.highWater && decoded.expires > Date.now(), 409, 'STALE_CURSOR', 'History authorization or filters changed; reload timeline');
        const highWater = decoded?.highWater ?? c.highWater,
          records = await c.readEvents({
            ...q,
            highWater,
            before: decoded?.before,
            limit: q.limit + 1
          });
        let previous = Infinity;
        const ids = new Set();
        for (const {
          event: e,
          grant
        } of records) {
          assert(grant?.view === true && Number.isSafeInteger(e.sequence) && e.sequence > 0 && e.sequence < previous && e.sequence <= highWater && (!decoded || e.sequence < decoded.before) && String(e.goalId) === goalId && !ids.has(e.id), 409, 'INVALID_HISTORY', 'History ordering or scope invalid');
          ids.add(e.id);
          previous = e.sequence;
        }
        const selected = records.slice(0, q.limit),
          events = selected.map(r => project(r.event, r.grant));
        return {
          goal: c.goal,
          events,
          coverage: c.coverage,
          nextCursor: records.length > q.limit ? cursor.seal({
            binding: bind,
            highWater,
            before: selected.at(-1).event.sequence,
            expires: decoded?.expires ?? Date.now() + 3600000
          }) : null
        };
      });
    }
  };
}
module.exports = {
  createHistoryService
};
