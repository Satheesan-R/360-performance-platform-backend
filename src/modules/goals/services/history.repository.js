'use strict';

const mongoose = require('mongoose'),
  {
    assert
  } = require('./history-domain'),
  cursor = require('./history-cursor');
const {
  withReadContext
} = require('./alignment.repository');
const {
  createTrustedAdapters
} = require('./my-goals.repository');
const readAccess = require('./readaccess'),
  Goal = require('../models/goal'),
  {
    HistoryEvent
  } = require('../models/goal-history-event');
const policy = require('./history.policy');
async function load(auth, session) {
  const base = await createTrustedAdapters().loadPersonalContext(auth, session);
  const snapshot = await require('./create-objective.repository').createContextLoader()(auth, {}, session);
  const stages = readAccess.authorizedGoalStages(base.actor, {
    $in: base.rawPlans.map(p => p._id)
  });
  const goals = await Goal.aggregate(stages).session(session);
  const view = require('./create-objective.policy'),
    ctx = view.view(snapshot);
  const visible = goals.filter(g => view.visible(ctx, g));
  return {
    base,
    snapshot,
    goals: visible
  };
}
function choice(g, c) {
  return {
    id: String(g._id),
    title: g.title,
    planId: String(g.planId),
    planTitle: c.base.rawPlans.find(p => String(p._id) === String(g.planId))?.name,
    scope: g.level,
    ownerName: Array.isArray(g.owner) ? null : [g.owner?.firstName, g.owner?.lastName].filter(Boolean).join(' ') || null
  };
}
function createHistoryRepository() {
  return {
    async options(auth) {
      return withReadContext(async session => {
        const c = await load(auth, session);
        return {
          goals: c.goals.map(g => choice(g, c)),
          complete: true
        };
      });
    },
    async withReadContext(auth, goalId, work) {
      return withReadContext(async session => {
        const c = await load(auth, session),
          goal = c.goals.find(g => String(g._id) === goalId);
        assert(goal, 404, 'NOT_FOUND', 'Goal unavailable');
        const p = await policy.prepare(c.base, goal, session);
        const policyFacts = {
          version: 1,
          organization: c.snapshot.organization,
          users: c.snapshot.User,
          employees: c.snapshot.Employee,
          departments: c.snapshot.Department,
          teams: c.snapshot.Team
        };
        // Only authorization facts enter the fingerprint; internal locks and business/history counters do not.
        const clean = v => JSON.parse(JSON.stringify(v, (k, x) => ['__v', 'updatedAt', 'createdAt'].includes(k) ? undefined : x));
        const binding = {
          goalId,
          organizationId: c.base.organizationId,
          userId: String(c.base.actor.user._id),
          employeeId: c.base.employeeId,
          policy: cursor.fingerprint(clean(policyFacts))
        };
        const context = {
          goal: choice(goal, c),
          coverage: goal.historyCoverage || 'unknown',
          highWater: goal.historySequence ?? 0,
          binding,
          base: c.base,
          policy: p,
          visibleIds: new Set(c.goals.map(g => String(g._id)))
        };
        assert(Number.isSafeInteger(context.highWater) && context.highWater >= 0 && ['complete', 'partial', 'unknown'].includes(context.coverage), 409, 'HISTORY_UNAVAILABLE', 'History metadata invalid');
        context.readEvents = async q => {
          const filter = {
            goalId: goal._id,
            planId: goal.planId,
            organizationId: goal.organizationId,
            sequence: {
              $lte: q.highWater,
              ...(q.before ? {
                $lt: q.before
              } : {})
            }
          };
          if (q.category) filter.category = q.category;
          if (q.from || q.to) {
            filter.occurredAt = {};
            if (q.from) filter.occurredAt.$gte = new Date(q.from + 'T00:00:00Z');
            if (q.to) filter.occurredAt.$lte = new Date(q.to + 'T23:59:59.999Z');
          }
          const rows = await HistoryEvent.find({
            $and: [filter, p.eventVisibilityFilter]
          }).sort({
            sequence: -1
          }).limit(q.limit).session(session).lean();
          return rows.map(e => ({
            event: {
              ...e,
              id: cursor.opaqueId(goalId, String(e._id)),
              occurredAt: e.occurredAt.toISOString()
            },
            grant: policy.grants(context, e)
          }));
        };
        return work(context);
      });
    }
  };
}
module.exports = {
  createHistoryRepository
};
