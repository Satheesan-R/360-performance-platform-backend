'use strict';

const crypto = require('crypto'),
  {
    assert,
    TYPES
  } = require('./history-domain');
const contexts = new WeakMap();
async function begin(session, auth, planId, organizationId) {
  assert(session?.inTransaction?.() === true && !contexts.has(session), 503, 'HISTORY_CONTEXT_REQUIRED', 'Guarded history transaction required');
  // Read-only metadata migrations may share the guard; no synthetic actor/event is emitted for them.
  if (auth) {
    const actor = await require('./history-context').trustedActor(auth, session);
    assert(String(actor.organizationId) === String(organizationId), 403, 'HISTORY_IDENTITY_REQUIRED', 'Actor organization mismatch');
    for (const [Model, id] of [[require('../../organization/models/organization'), organizationId], [require('../../auth/models/usermodel'), actor.userId], [require('../../auth/models/employee'), actor.employeeId]]) {
      const row = await Model.findOneAndUpdate({
        _id: id
      }, {
        $inc: {
          __v: 1
        }
      }, {
        session,
        returnDocument: 'after',
        timestamps: false
      }).select('_id').lean();
      assert(row, 409, 'HISTORY_CONTEXT_CHANGED', 'History identity changed');
    }
  }
  const before = await require('./history-context').capture(planId, organizationId, session);
  contexts.set(session, {
    auth,
    planId,
    organizationId,
    before,
    correlationId: crypto.randomUUID()
  });
}
function cancel(session) {
  contexts.delete(session);
}
async function append(session, goal, event, {
  legacy = false
} = {}) {
  const c = contexts.get(session);
  assert(c && session.inTransaction() && String(goal.planId) === String(c.planId) && String(goal.organizationId) === String(c.organizationId), 409, 'HISTORY_CONTEXT_REQUIRED', 'Registered Plan-guarded history transaction required');
  const Goal = require('../models/goal'),
    storage = require('../models/goal-history-event');
  assert(Number.isSafeInteger(goal.historySequence) && goal.historySequence >= 0 && goal.historySequence < Number.MAX_SAFE_INTEGER && goal.historyInitializedAt && ['complete', 'partial', 'unknown'].includes(goal.historyCoverage), 409, 'HISTORY_MIGRATION_REQUIRED', 'Initialize Goal history before business writes');
  assert(Object.hasOwn(TYPES, event.type), 409, 'INVALID_HISTORY', 'Unknown history event');
  const updated = await Goal.findOneAndUpdate({
    _id: goal._id,
    planId: goal.planId,
    organizationId: goal.organizationId,
    historySequence: goal.historySequence
  }, {
    $inc: {
      historySequence: 1
    },
    ...(goal.historyCoverage === 'unknown' ? {
      $set: {
        historyCoverage: 'partial'
      }
    } : {})
  }, {
    session,
    returnDocument: 'after',
    timestamps: false,
    runValidators: true
  }).select('historySequence').lean();
  assert(updated, 409, 'HISTORY_CONFLICT', 'Goal history changed');
  const {
    goalId,
    planId,
    organizationId,
    ...payload
  } = event;
  await storage.HistoryEvent.create([{
    ...payload,
    goalId: goal._id,
    planId: goal.planId,
    organizationId: goal.organizationId,
    sequence: updated.historySequence,
    category: TYPES[event.type],
    origin: legacy ? 'legacy' : 'live',
    correlationId: c.correlationId
  }], {
    session
  });
  goal.historySequence = updated.historySequence;
}
async function finish(session) {
  const c = contexts.get(session);
  assert(c, 503, 'HISTORY_CONTEXT_REQUIRED', 'History transaction missing');
  try {
    const h = require('./history-context'),
      after = await h.capture(c.planId, c.organizationId, session),
      events = h.buildEvents(c.before, after);
    if (!events.length) return;
    await require('../models/goal-history-event').storageReady();
    const actor = await h.trustedActor(c.auth, session);
    assert(String(actor.organizationId) === String(c.organizationId), 403, 'HISTORY_IDENTITY_REQUIRED', 'Actor organization changed');
    const goals = new Map(after.goals.map(g => [String(g._id), g]));
    for (const e of events) await append(session, goals.get(String(e.goalId)), {
      ...e,
      actorEmployeeId: actor.employeeId,
      actorUserId: actor.userId,
      actorName: actor.name
    });
  } finally {
    contexts.delete(session);
  }
}
// Migration uses the same Plan lock with an explicit privileged operator; never called by GET.
async function importLegacy(session, goal, events) {
  const c = contexts.get(session);
  assert(c, 409, 'HISTORY_CONTEXT_REQUIRED', 'Migration Plan lock required');
  for (const e of events) await append(session, goal, e, {
    legacy: true
  });
}
module.exports = {
  begin,
  finish,
  cancel,
  append,
  importLegacy
};
