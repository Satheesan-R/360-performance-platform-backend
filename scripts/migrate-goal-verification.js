'use strict';
// Explicit operator tool; importing it never connects or changes data.
const mongoose = require('mongoose');
const { parseArgs } = require('./migrate-goal-check-ins');
const { mappedPerson } = require('../src/modules/goals/services/measurement-context');
const { createTrustedLoaders } = require('../src/modules/goals/services/check-in.repository');
const { projections } = require('../src/modules/goals/services/measurement-history');
const { approvedActivation } = require('../src/modules/goals/services/check-in.policy');
const { assert } = require('../src/modules/goals/services/check-in.validation');
const { createAuthorizedWrite } = require('../src/modules/goals/services/create-objective.guard');
const verification = require('../src/modules/goals/models/verification-decision');
const models = {
  Goal: require('../src/modules/goals/models/goal'), GoalPlan: require('../src/modules/goals/models/goalplan'),
  KeyResult: require('../src/modules/goals/models/keyresult'), GoalCheckIn: require('../src/modules/goals/models/goalcheckin'),
  Organization: require('../src/modules/organization/models/organization'), User: require('../src/modules/auth/models/usermodel'),
  Employee: require('../src/modules/auth/models/employee'), Department: require('../src/modules/organization/models/department'),
  Team: require('../src/modules/organization/models/team'),
};
function classify(c) {
  if (!c?.historyComplete) return 'review_history';
  if (!approvedActivation(c) || c.goal.status !== 'active' || c.plan.status !== 'active'
    || c.goal.aggregationMode !== 'own_key_results' || !c.noConfiguredAncestorContribution) return 'review_eligibility';
  if (c.rawGoal.verificationStatus !== undefined) return 'existing_metadata';
  return 'eligible';
}
async function observe(organizationId, goalId, session = null) {
  const raw = await models.Goal.findOne({ _id: goalId, organizationId }).session(session).lean();
  const person = raw && await mappedPerson(raw.ownerEmployeeId, organizationId, session);
  if (!person) return { classification: 'review_identity' };
  const record = await models.GoalCheckIn.findOne({ goalId, organizationId }).select('_id keyResultId').session(session).lean();
  if (!record) return { classification: 'review_unmeasured' };
  try {
    const context = await createTrustedLoaders().loadAuthorizedContext({ id: String(person.user._id) }, { goalId: String(goalId) }, session);
    return { context, classification: classify(context), dependencies: context.dependencies };
  } catch (error) { if (error.statusCode) return { classification: 'review_context' }; throw error; }
}
async function runMigration({ organizationId, apply = false, provision = false } = {}) {
  assert(mongoose.isObjectIdOrHexString(organizationId) && typeof apply === 'boolean' && typeof provision === 'boolean' && (!provision || apply),
    400, 'INVALID_INPUT', 'Explicit organization required; provisioning requires apply');
  organizationId = new mongoose.Types.ObjectId(String(organizationId));
  if (provision) await verification.provisionStorage();
  if (apply) assert(await verification.storageReady(), 503, 'VERIFICATION_STORAGE_UNAVAILABLE', 'Provision verification storage explicitly first');
  const result = { mode: apply ? 'apply' : 'dry_run', organizationId: String(organizationId), classifications: {}, initialized: 0 };
  const guarded = createAuthorizedWrite({ models, loadAuthorizedContext: (actor, query, session) => observe(organizationId, query.goalId, session),
    authorize: c => { assert(c.classification === 'eligible', 409, 'LOCKED', 'Migration eligibility changed'); return { dependencies: c.dependencies }; } });
  const cursor = models.Goal.find({ organizationId }).select('_id').lean().cursor();
  try {
    for await (const raw of cursor) {
      const c = await observe(organizationId, raw._id);
      result.classifications[c.classification] = (result.classifications[c.classification] || 0) + 1;
      if (!apply || c.classification !== 'eligible') continue;
      await guarded(null, { goalId: raw._id }, async (fresh, session) => {
        const c = fresh.context, p = projections(c.keyResults);
        const changed = await models.Goal.updateOne({ _id: raw._id, organizationId, version: c.goal.version,
          approvalRevision: c.goal.approvalRevision, checkInRevision: c.goal.checkInRevision, verificationStatus: { $exists: false } },
        { $set: { verifiedProgress: p.verifiedProgress, verificationStatus: p.verificationStatus } },
        { session, timestamps: false, runValidators: true });
        assert(changed.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed during migration');
        for (const k of p.keys) await models.KeyResult.updateOne({ _id: k.id, organizationId, goalId: c.goal.id },
          { $set: { verifiedActual: k.verifiedActual, verifiedProgress: k.verifiedProgress, verificationStatus: k.verificationStatus } },
          { session, timestamps: false, runValidators: true });
      });
      result.initialized++;
    }
  } finally { await cursor.close(); }
  return result;
}
async function run(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  await mongoose.connect(options.uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  try { return await runMigration(options); } finally { await mongoose.disconnect(); }
}
if (require.main === module) run().then(r => console.log(JSON.stringify(r, null, 2))).catch(() => {
  console.error('Verification migration failed; review the explicit target and database prerequisites'); process.exitCode = 1;
});
module.exports = { classify, observe, runMigration, parseArgs, run };
