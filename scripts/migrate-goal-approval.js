'use strict';
// Explicit operator tool: never connects or writes merely by being imported.
const mongoose = require('mongoose');
const records = require('../src/modules/goals/models/approval-records');
const models = {
  Goal: require('../src/modules/goals/models/goal'), GoalPlan: require('../src/modules/goals/models/goalplan'),
  KeyResult: require('../src/modules/goals/models/keyresult'), GoalCheckIn: require('../src/modules/goals/models/goalcheckin'),
  Organization: require('../src/modules/organization/models/organization'), User: require('../src/modules/auth/models/usermodel'),
  Employee: require('../src/modules/auth/models/employee'),
};
const { supportedGoal } = require('../src/modules/goals/services/key-result.validation');
const { workflowReady, same, validId, assert } = require('../src/modules/goals/services/approval.validation');
const { createAuthorizedWrite } = require('../src/modules/goals/services/create-objective.guard');
const initial = () => ({ approvalRevision: 0, currentSubmissionId: null, approvedVersion: null, approvedSubmissionId: null });
const fields = Object.keys(initial());
function classifyGoal(goal, observation) {
  if (fields.some(field => Object.hasOwn(goal, field))) return workflowReady(goal) ? 'existing_metadata' : 'review_partial_metadata';
  if (!supportedGoal(goal)) return 'review_legacy';
  if (goal.status !== 'draft' || goal.approval !== 'not_submitted' || !observation.planEditable) return 'review_workflow_or_lifecycle';
  if (!observation.identityValid) return 'review_identity';
  if (observation.hasHistory !== false || !observation.associationsKnown || observation.submissionCount !== 0) return 'review_history';
  return 'eligible';
}
async function observe(organizationId, goalId, session = null) {
  const scope = { organizationId };
  const goal = await models.Goal.findOne({ ...scope, _id: goalId }).session(session).lean();
  assert(goal, 404, 'UNAVAILABLE', 'Migration Goal unavailable');
  const organization = await models.Organization.findOne({ _id: organizationId, singletonKey: 'company', status: 'active' }).session(session).lean();
  const plan = await models.GoalPlan.findOne({ ...scope, _id: goal.planId }).session(session).lean();
  const employee = await models.Employee.findOne({ ...scope, _id: goal.ownerEmployeeId }).session(session).lean();
  const accounts = employee ? await models.User.find({ employee: employee._id }).limit(2).session(session).lean() : [];
  const user = accounts.length === 1 ? accounts[0] : null;
  const reverse = user ? await models.Employee.find({ user: user._id }).select('_id').limit(2).session(session).lean() : [];
  const keys = await models.KeyResult.find({ goalId: goal._id }).select('_id organizationId planId goalId startValue currentValue checkInCount').session(session).lean();
  const history = await models.GoalCheckIn.exists({ $or: [{ goalId: goal._id }, { keyResultId: { $in: keys.map(key => key._id) } }] }).session(session);
  const submissionCount = await records.Submission.countDocuments({ goalId: goal._id }).session(session);
  const observation = {
    planEditable: !!organization && !!plan && ['draft', 'active'].includes(plan.status),
    identityValid: !!employee && !!user && user.status === 'active' && (!employee.user || same(employee.user, user._id))
      && reverse.length <= 1 && (!reverse[0] || same(reverse[0]._id, employee._id)),
    associationsKnown: keys.every(key => same(key.organizationId, organizationId) && same(key.planId, goal.planId)),
    hasHistory: !!history || keys.some(key => key.checkInCount !== 0 || key.currentValue !== key.startValue), submissionCount,
  };
  const dependencies = [organization && { model: 'Organization', id: organization._id },
    plan && { model: 'GoalPlan', id: plan._id }, user && { model: 'User', id: user._id },
    employee && { model: 'Employee', id: employee._id }, { model: 'Goal', id: goal._id },
    ...keys.map(key => ({ model: 'KeyResult', id: key._id }))].filter(Boolean);
  return { goal, observation, classification: classifyGoal(goal, observation), dependencies };
}
async function runMigration({ organizationId, apply = false, provision = false } = {}) {
  assert(validId(organizationId) && typeof apply === 'boolean' && typeof provision === 'boolean',
    400, 'INVALID_INPUT', 'Explicit organization and migration mode required');
  assert(!provision || apply, 400, 'INVALID_INPUT', 'Storage provisioning requires explicit apply mode');
  organizationId = new mongoose.Types.ObjectId(String(organizationId));
  if (provision) await records.provisionStorage();
  const ids = await models.Goal.find({ organizationId }).select('_id').sort({ _id: 1 }).lean();
  const result = { mode: apply ? 'apply' : 'dry_run', organizationId: String(organizationId), classifications: {}, initialized: 0 };
  const guarded = createAuthorizedWrite({ models, loadAuthorizedContext: (actor, query, session) => observe(organizationId, query.goalId, session),
    authorize: context => {
      assert(context.classification === 'eligible', 409, 'LOCKED', 'Migration eligibility changed; review the Goal');
      return { dependencies: context.dependencies };
    } });
  for (const { _id } of ids) {
    const context = await observe(organizationId, _id);
    result.classifications[context.classification] = (result.classifications[context.classification] || 0) + 1;
    if (apply && context.classification === 'eligible') {
      await guarded(null, { goalId: _id }, async (fresh, session) => {
        const filter = { _id, organizationId, version: fresh.goal.version, status: 'draft', approval: 'not_submitted' };
        for (const field of fields) filter[field] = { $exists: false };
        const changed = await models.Goal.updateOne(filter, { $set: initial() }, { session, timestamps: false, runValidators: true });
        assert(changed.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed during migration');
      });
      result.initialized++;
    }
  }
  return result;
}
function parseArgs(args) {
  const options = { apply: false, provision: false };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--apply') options.apply = true;
    else if (flag === '--provision') options.provision = true;
    else if (['--uri', '--organization'].includes(flag)) {
      assert(typeof args[index + 1] === 'string' && !args[index + 1].startsWith('--'), 400, 'INVALID_INPUT', 'Migration flag requires a value');
      options[flag === '--uri' ? 'uri' : 'organizationId'] = args[++index];
    } else assert(false, 400, 'INVALID_INPUT', 'Unknown migration flag');
  }
  assert(typeof options.uri === 'string' && /^mongodb(?:\+srv)?:\/\//.test(options.uri) && validId(options.organizationId),
    400, 'INVALID_INPUT', 'Provide explicit --uri and --organization; no application URI fallback is used');
  assert(!options.provision || options.apply, 400, 'INVALID_INPUT', 'Provisioning requires --apply');
  return options;
}
async function run(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  await mongoose.connect(options.uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  try { return await runMigration(options); } finally { await mongoose.disconnect(); }
}
if (require.main === module) run().then(result => console.log(JSON.stringify(result, null, 2))).catch(() => {
  console.error('Goal approval migration failed; review the explicit target and database prerequisites'); process.exitCode = 1;
});
module.exports = { initial, classifyGoal, observe, runMigration, parseArgs, run };
