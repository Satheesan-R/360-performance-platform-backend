'use strict';

const mongoose = require('mongoose'),
  crypto = require('crypto');
const {
  assert
} = require('../src/modules/goals/services/history-domain');
const Goal = require('../src/modules/goals/models/goal'),
  Plan = require('../src/modules/goals/models/goalplan');
const storage = require('../src/modules/goals/models/goal-history-event'),
  context = require('../src/modules/goals/services/history-context'),
  writer = require('../src/modules/goals/services/history-writer');
async function runMigration({
  goalId,
  dryRun = true,
  connection = mongoose.connection
} = {}) {
  assert(mongoose.isObjectIdOrHexString(goalId), 400, 'INVALID_GOAL', 'Explicit Goal id required');
  return connection.transaction(async session => {
    let goal = await Goal.findById(goalId).session(session).lean();
    assert(goal, 404, 'NOT_FOUND', 'Goal unavailable');
    const plan = dryRun ? await Plan.findOne({
      _id: goal.planId,
      organizationId: goal.organizationId
    }).session(session).lean() : await Plan.findOneAndUpdate({
      _id: goal.planId,
      organizationId: goal.organizationId
    }, {
      $inc: {
        writeVersion: 1
      }
    }, {
      session,
      returnDocument: 'after',
      timestamps: false
    }).lean();
    assert(plan, 409, 'INVALID_PLAN', 'Plan unavailable');
    goal = await Goal.findById(goalId).session(session).lean();
    if (goal.historyInitializedAt) {
      assert(Number.isSafeInteger(goal.historySequence), 409, 'INVALID_HISTORY', 'History metadata inconsistent');
      return {
        goalId: String(goal._id),
        alreadyInitialized: true,
        events: 0,
        dryRun
      };
    }
    assert((await storage.HistoryEvent.countDocuments({
      goalId: goal._id
    }).session(session)) === 0, 409, 'INVALID_HISTORY', 'Unexpected preexisting ledger; investigate before migration');
    const full = await context.capture(goal.planId, goal.organizationId, session);
    const empty = {
      plan: full.plan,
      goals: [],
      progress: new Map()
    };
    const events = context.buildEvents(empty, full, {
      legacy: true
    }).filter(e => String(e.goalId) === String(goal._id));
    const manifest = crypto.createHash('sha256').update(JSON.stringify(events.map(e => [e.eventKey, e.occurredAt]))).digest('hex');
    if (dryRun) return {
      goalId: String(goal._id),
      events: events.length,
      coverage: events.length ? 'partial' : 'unknown',
      manifest,
      dryRun: true
    };
    await storage.storageReady();
    const metadata = {
      historySequence: 0,
      historyCoverage: events.length ? 'partial' : 'unknown',
      historyInitializedAt: new Date()
    };
    const r = await Goal.updateOne({
      _id: goal._id,
      historyInitializedAt: {
        $exists: false
      }
    }, {
      $set: metadata
    }, {
      session,
      timestamps: false,
      runValidators: true
    });
    assert(r.modifiedCount === 1, 409, 'HISTORY_CONFLICT', 'History initialization changed');
    Object.assign(goal, metadata);
    await writer.begin(session, null, goal.planId, goal.organizationId);
    try {
      await writer.importLegacy(session, goal, events.map(e => ({
        ...e,
        provenance: {
          ...e.provenance,
          manifest,
          importedFrom: e.sourceKind,
          sourceTimestamp: e.occurredAt.toISOString()
        }
      })));
    } finally {
      writer.cancel(session);
    }
    return {
      goalId: String(goal._id),
      events: events.length,
      coverage: metadata.historyCoverage,
      manifest,
      dryRun: false
    };
  }, {
    readPreference: 'primary',
    readConcern: {
      level: 'snapshot'
    },
    writeConcern: {
      w: 'majority'
    }
  });
}
if (require.main === module) (async () => {
  const uri = process.env.MONGODB_URI;
  assert(uri, 503, 'CONFIG_REQUIRED', 'Operator MONGODB_URI required');
  await mongoose.connect(uri, {
    autoIndex: false,
    autoCreate: false
  });
  try {
    console.log(JSON.stringify(await runMigration({
      goalId: process.argv[2],
      dryRun: !process.argv.includes('--apply')
    })));
  } finally {
    await mongoose.disconnect();
  }
})().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
module.exports = {
  runMigration
};
