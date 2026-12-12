'use strict';

// Explicit operator tool. Importing it never connects or provisions collections.
const mongoose = require('mongoose');
const {
  parseArgs
} = require('./migrate-goal-check-ins');
const {
  assert
} = require('../src/modules/goals/services/check-in.validation');
const {
  supportedGoal
} = require('../src/modules/goals/services/key-result.validation');
const {
  workflowReady
} = require('../src/modules/goals/services/approval.validation');
const {
  mappedPerson
} = require('../src/modules/goals/services/measurement-context');
const {
  createAuthorizedWrite
} = require('../src/modules/goals/services/create-objective.guard');
const integration = require('../src/modules/goals/services/progress-integration');
const audit = require('../src/modules/goals/models/aggregation-change');
const models = {
  Goal: require('../src/modules/goals/models/goal'),
  GoalPlan: require('../src/modules/goals/models/goalplan'),
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'),
  Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'),
  Team: require('../src/modules/organization/models/team'),
  KeyResult: require('../src/modules/goals/models/keyresult')
};
function classify(raw, plan) {
  if (raw?.aggregationConfig != null) {
    try {
      integration.configuration(raw);
      return 'existing_metadata';
    } catch {
      return 'review_configuration';
    }
  }
  if (!raw || !plan || !['draft', 'active'].includes(plan.status) || !['draft', 'active'].includes(raw.status)) return 'review_frozen_or_historical';
  if (!supportedGoal(raw) || raw.aggregationMode !== 'own_key_results' || !workflowReady(raw) || !Number.isSafeInteger(raw.checkInRevision) || raw.checkInRevision < 0) return 'review_metadata';
  return 'candidate';
}
async function observe(organizationId, goalId, session = null) {
  const raw = await models.Goal.findOne({
    _id: goalId,
    organizationId
  }).session(session).lean();
  const plan = raw && (await models.GoalPlan.findOne({
    _id: raw.planId,
    organizationId
  }).session(session).lean());
  const classification = classify(raw, plan);
  if (classification !== 'candidate') return {
    classification
  };
  try {
    const person = await mappedPerson(raw.ownerEmployeeId, organizationId, session);
    if (!person) return {
      classification: 'review_identity'
    };
    const c = await require('../src/modules/goals/services/approval.repository').createTrustedLoaders().loadAuthorizedContext({
      id: String(person.user._id)
    }, {
      goalId: String(goalId)
    }, session);
    const graph = await integration.loadPlanGraph({
      planId: raw.planId,
      organizationId,
      session
    });
    return {
      classification: 'eligible',
      raw,
      person,
      dependencies: c.dependencies,
      goal: graph.goals.find(g => g.id === String(goalId))
    };
  } catch (e) {
    if (e.statusCode) return {
      classification: 'review_graph_or_history'
    };
    throw e;
  }
}
async function runMigration({
  organizationId,
  apply = false,
  provision = false
} = {}) {
  assert(mongoose.isObjectIdOrHexString(organizationId) && typeof apply === 'boolean' && typeof provision === 'boolean' && (!provision || apply), 400, 'INVALID_INPUT', 'Explicit organization required; provision requires apply');
  organizationId = new mongoose.Types.ObjectId(String(organizationId));
  if (provision) await audit.provisionStorage();
  if (apply) assert(await audit.storageReady(), 503, 'AGGREGATION_STORAGE_UNAVAILABLE', 'Provision aggregation audit explicitly first');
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
      const c = await observe(organizationId, row._id);
      result.classifications[c.classification] = (result.classifications[c.classification] || 0) + 1;
      if (!apply || c.classification !== 'eligible') continue;
      await guarded(null, {
        goalId: row._id
      }, async (fresh, session) => {
        const g = fresh.raw,
          configuration = integration.configuration(g);
        const changed = await models.Goal.updateOne({
          _id: g._id,
          organizationId,
          version: g.version,
          approvalRevision: g.approvalRevision,
          checkInRevision: g.checkInRevision,
          aggregationConfig: {
            $exists: false
          }
        }, {
          $set: {
            aggregationConfig: configuration,
            verificationIncomplete: fresh.goal.ownProgress.verificationIncomplete
          }
        }, {
          session,
          timestamps: false,
          runValidators: true
        });
        assert(changed.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed during migration');
        await audit.AggregationChange.create([{
          goalId: g._id,
          organizationId,
          planId: g.planId,
          actorEmployeeId: fresh.person.employee._id,
          actorUserId: fresh.person.user._id,
          fromVersion: g.version,
          toVersion: g.version,
          previous: {
            mode: 'own_key_results',
            representation: 'implicit'
          },
          proposed: configuration,
          reason: 'Initialize explicit own-KR metadata without changing the approved definition',
          createdAt: new Date()
        }], {
          session
        });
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
  console.error('Aggregation migration failed; review explicit target and prerequisites');
  process.exitCode = 1;
});
module.exports = {
  classify,
  observe,
  runMigration,
  parseArgs,
  run
};
