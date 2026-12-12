'use strict';
// Explicit operator tool. Importing this file never connects or migrates data.
const mongoose = require('mongoose');
const Goal = require('../src/modules/goals/models/goal');
const GoalCheckIn = require('../src/modules/goals/models/goalcheckin');
const { observe: observeApproval } = require('./migrate-goal-approval');
const { supportedGoal } = require('../src/modules/goals/services/key-result.validation');
const { workflowReady } = require('../src/modules/goals/services/approval.validation');
const { assert, integer, validId } = require('../src/modules/goals/services/check-in.validation');
const { createAuthorizedWrite } = require('../src/modules/goals/services/create-objective.guard');
const models = {
  Goal, GoalPlan: require('../src/modules/goals/models/goalplan'), KeyResult: require('../src/modules/goals/models/keyresult'),
  Organization: require('../src/modules/organization/models/organization'), User: require('../src/modules/auth/models/usermodel'),
  Employee: require('../src/modules/auth/models/employee'),
};
function classifyGoal(goal, observation) {
  if (Object.hasOwn(goal, 'checkInRevision')) return integer(goal.checkInRevision) ? 'existing_metadata' : 'review_invalid_revision';
  if (!supportedGoal(goal) || !workflowReady(goal)) return 'review_legacy_or_approval';
  if (!['draft', 'active'].includes(goal.status) || !observation.planEditable) return 'review_lifecycle';
  if (!observation.identityValid) return 'review_identity';
  if (observation.hasHistory !== false || !observation.associationsKnown) return 'review_history';
  return 'eligible';
}
async function observe(organizationId, goalId, session = null) {
  const context = await observeApproval(organizationId, goalId, session);
  return { ...context, classification: classifyGoal(context.goal, context.observation) };
}
async function runMigration({ organizationId, apply = false, provision = false } = {}) {
  assert(validId(organizationId) && typeof apply === 'boolean' && typeof provision === 'boolean' && (!provision || apply),
    400, 'INVALID_INPUT', 'Explicit organization and migration mode required; provisioning requires apply');
  organizationId = new mongoose.Types.ObjectId(String(organizationId));
  if (provision) {
    await GoalCheckIn.createCollection();
    // Existing stronger per-KR constraint, never a replacement or a new collection.
    await GoalCheckIn.collection.createIndex({ keyResultId: 1, sequence: 1 }, { unique: true });
  }
  const result = { mode: apply ? 'apply' : 'dry_run', organizationId: String(organizationId), classifications: {}, initialized: 0 };
  const guarded = createAuthorizedWrite({ models,
    loadAuthorizedContext: (actor, query, session) => observe(organizationId, query.goalId, session),
    authorize: context => {
      assert(context.classification === 'eligible', 409, 'LOCKED', 'Migration eligibility changed; review the Goal');
      return { dependencies: context.dependencies };
    } });
  const cursor = Goal.find({ organizationId }).select('_id').sort({ _id: 1 }).lean().cursor();
  try {
    for await (const { _id } of cursor) {
      const context = await observe(organizationId, _id);
      result.classifications[context.classification] = (result.classifications[context.classification] || 0) + 1;
      if (apply && context.classification === 'eligible') {
        await guarded(null, { goalId: _id }, async (fresh, session) => {
          const changed = await Goal.updateOne({ _id, organizationId, version: fresh.goal.version,
            status: fresh.goal.status, approvalRevision: fresh.goal.approvalRevision, checkInRevision: { $exists: false } },
          { $set: { checkInRevision: 0 } }, { session, timestamps: false, runValidators: true });
          assert(changed.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed during migration');
        });
        result.initialized++;
      }
    }
  } finally { await cursor.close(); }
  return result;
}
function parseArgs(args) {
  const result = { apply: false, provision: false }, seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    assert(!seen.has(flag), 400, 'INVALID_INPUT', 'Duplicate migration flag'); seen.add(flag);
    if (flag === '--apply' || flag === '--provision') result[flag.slice(2)] = true;
    else if (flag === '--uri' || flag === '--organization') {
      assert(typeof args[i + 1] === 'string' && !args[i + 1].startsWith('--'), 400, 'INVALID_INPUT', 'Migration flag requires a value');
      result[flag === '--uri' ? 'uri' : 'organizationId'] = args[++i];
    } else assert(false, 400, 'INVALID_INPUT', 'Unknown migration flag');
  }
  assert(typeof result.uri === 'string' && /^mongodb(?:\+srv)?:\/\//.test(result.uri) && validId(result.organizationId)
    && (!result.provision || result.apply), 400, 'INVALID_INPUT', 'Provide explicit --uri and --organization; provisioning requires --apply');
  return result;
}
async function run(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  await mongoose.connect(options.uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  try { return await runMigration(options); } finally { await mongoose.disconnect(); }
}
if (require.main === module) run().then(result => console.log(JSON.stringify(result, null, 2))).catch(() => {
  console.error('Check-in migration failed; review the explicit target and database prerequisites'); process.exitCode = 1;
});
module.exports = { classifyGoal, observe, runMigration, parseArgs, run };
