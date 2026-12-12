'use strict';

const mongoose = require('mongoose');
const {
  parseArgs
} = require('./migrate-goal-check-ins');
const {
  assert,
  integer
} = require('../src/modules/goals/services/check-in.validation');
const {
  supportedGoal
} = require('../src/modules/goals/services/key-result.validation');
const {
  workflowReady
} = require('../src/modules/goals/services/approval.validation');
const {
  models,
  metadataReady,
  createTrustedLoaders
} = require('../src/modules/goals/services/completion-context');
const {
  mappedPerson
} = require('../src/modules/goals/services/measurement-context');
const {
  createAuthorizedWrite
} = require('../src/modules/goals/services/create-objective.guard');
const records = require('../src/modules/goals/models/completion-records');
const fields = ['completionRevision', 'currentCompletionRequestId', 'confirmedCompletionId', 'completedAt'];
function classify(raw, plan) {
  if (fields.some(f => Object.hasOwn(raw, f))) return fields.every(f => Object.hasOwn(raw, f)) && metadataReady(raw) ? 'existing_metadata' : 'review_partial_metadata';
  if (!plan || !['draft', 'active'].includes(plan.status) || !['draft', 'active'].includes(raw.status)) return 'review_frozen_or_historical';
  if (!supportedGoal(raw) || !workflowReady(raw) || !integer(raw.checkInRevision)) return 'review_metadata';
  return 'candidate';
}
async function observe(organizationId, goalId, session = null) {
  const raw = await models.Goal.findOne({
    _id: goalId,
    organizationId
  }).session(session).lean();
  if (!raw) return {
    classification: 'review_missing'
  };
  const plan = await models.GoalPlan.findOne({
      _id: raw.planId,
      organizationId
    }).session(session).lean(),
    classification = classify(raw, plan);
  if (classification !== 'candidate') return {
    classification
  };
  const person = await mappedPerson(raw.ownerEmployeeId, organizationId, session);
  if (!person) return {
    classification: 'review_identity'
  };
  try {
    const c = await createTrustedLoaders().loadAuthorizedContext({
      id: String(person.user._id)
    }, {
      goalId: String(goalId)
    }, session);
    if (!c.graph || c.history.requests.some(r => String(r.goalId) === String(goalId)) || c.history.events.some(e => String(e.goalId) === String(goalId))) return {
      classification: 'review_history'
    };
    return {
      classification: 'eligible',
      context: c,
      dependencies: c.dependencies
    };
  } catch (e) {
    if (e.statusCode) return {
      classification: 'review_context'
    };
    throw e;
  }
}
async function runMigration({
  organizationId,
  apply = false,
  provision = false
} = {}) {
  assert(mongoose.isObjectIdOrHexString(organizationId) && typeof apply === 'boolean' && typeof provision === 'boolean' && (!provision || apply), 400, 'INVALID_INPUT', 'Explicit organization required; provisioning requires apply');
  organizationId = new mongoose.Types.ObjectId(String(organizationId));
  if (provision) await records.provisionStorage();
  if (apply) assert(await records.storageReady(), 503, 'COMPLETION_STORAGE_UNAVAILABLE', 'Provision completion storage explicitly first');
  const result = {
    mode: apply ? 'apply' : 'dry_run',
    organizationId: String(organizationId),
    classifications: {},
    initialized: 0
  };
  const guarded = createAuthorizedWrite({
    models,
    loadAuthorizedContext: (_, q, s) => observe(organizationId, q.goalId, s),
    authorize: c => {
      assert(c.classification === 'eligible', 409, 'LOCKED', 'Migration eligibility changed');
      return {
        dependencies: c.dependencies
      };
    }
  });
  const cursor = models.Goal.find({
    organizationId
  }).select('_id').lean().cursor();
  try {
    for await (const row of cursor) {
      const observed = await observe(organizationId, row._id);
      result.classifications[observed.classification] = (result.classifications[observed.classification] || 0) + 1;
      if (!apply || observed.classification !== 'eligible') continue;
      await guarded(null, {
        goalId: row._id
      }, async (fresh, session) => {
        const g = fresh.context.goal;
        const changed = await models.Goal.updateOne({
          _id: g.id,
          organizationId,
          version: g.version,
          approvalRevision: g.approvalRevision,
          checkInRevision: g.checkInRevision,
          ...Object.fromEntries(fields.map(f => [f, {
            $exists: false
          }]))
        }, {
          $set: {
            completionRevision: 0,
            currentCompletionRequestId: null,
            confirmedCompletionId: null,
            completedAt: null
          }
        }, {
          session,
          timestamps: false,
          runValidators: true
        });
        assert(changed.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed during migration');
      });
      result.initialized++;
    }
  } finally {
    await cursor.close();
  }
  return result;
}
async function run(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  await mongoose.connect(options.uri, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 5000
  });
  try {
    return await runMigration(options);
  } finally {
    await mongoose.disconnect();
  }
}
if (require.main === module) run().then(r => console.log(JSON.stringify(r, null, 2))).catch(() => {
  console.error('Completion migration failed; review explicit target and prerequisites');
  process.exitCode = 1;
});
module.exports = {
  classify,
  observe,
  runMigration,
  parseArgs,
  run
};
