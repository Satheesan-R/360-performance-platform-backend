const mongoose = require('mongoose');
const GoalPlan = require('../models/goalplan');
const Goal = require('../models/goal');
const KeyResult = require('../models/keyresult');
const GoalCheckIn = require('../models/goalcheckin');
const Employee = require('../../auth/models/employee');
const User = require('../../auth/models/usermodel');
const Team = require('../../organization/models/team');
const { belongsToCompany } = require('../../organization/services/hierarchyservice');
const access = require('./access');
const v = require('./validation');

const plain = (record) => record.toObject ? record.toObject() : { ...record };
const keyView = (record) => ({ ...plain(record), progress: v.progress(record) });
const pageInfo = (page, limit, total) => ({ page, limit, total, totalPages: Math.ceil(total / limit) });
const scoped = (ctx, extra = {}) => ({ organizationId: ctx.organizationId, ...extra });

async function findPlan(ctx, id, session) {
  v.objectId(id, 'planId');
  const plan = await GoalPlan.findOne(scoped(ctx, { _id: id })).session(session || null);
  if (!plan) v.fail('Goal plan was not found', 404);
  return plan;
}

async function findGoal(ctx, id, session) {
  v.objectId(id, 'goalId');
  const goal = await Goal.findOne({ ...scoped(ctx, { _id: id }), ...access.visibility(ctx) }).session(session || null);
  if (!goal) v.fail('Goal was not found', 404);
  return goal;
}

async function findKey(ctx, id, session) {
  v.objectId(id, 'keyResultId');
  const key = await KeyResult.findOne(scoped(ctx, { _id: id })).session(session || null);
  if (!key) v.fail('Key result was not found', 404);
  const goal = await findGoal(ctx, String(key.goalId), session);
  return { key, goal };
}

async function withPlanLock(ctx, id, operation) {
  v.objectId(id, 'planId');
  // Serializing writes per plan prevents check-ins racing with closure, goal
  // completion, or metric changes. Both the current value and history commit together.
  return mongoose.connection.transaction(async (session) => {
    const plan = await GoalPlan.findOneAndUpdate(scoped(ctx, { _id: id }),
      { $inc: { writeVersion: 1 } }, { returnDocument: 'after', session, timestamps: false });
    if (!plan) v.fail('Goal plan was not found', 404);
    const history = require('./history-writer');
    await history.begin(session, { id:String(ctx.user._id) }, id, ctx.organizationId);
    try { Object.assign(ctx, await access.context({id:String(ctx.user._id)},session)); const result = await operation(plan, session); await history.finish(session); return result; }
    catch(error) { history.cancel(session); throw error; }
  });
}

function editablePlan(plan) {
  if (!['draft', 'active'].includes(plan.status)) v.fail('Closed or archived plans cannot be changed', 409);
}

function editableGoal(goal) {
  if (['completed', 'cancelled'].includes(goal.status)) v.fail('Reopen this goal before changing it', 409);
}

function validDates(plan) {
  if (plan.endDate < plan.startDate) v.fail('endDate must be on or after startDate');
}

async function createPlan(authUser, body) {
  const data = v.planInput(body, true);
  validDates(data);
  const ctx = await access.context(authUser);
  access.requireAdmin(ctx);
  return GoalPlan.create({ ...data, organizationId: ctx.organizationId, createdBy: ctx.user._id });
}

async function listPlans(authUser, query = {}) {
  const { page, limit } = v.pagination(query);
  const ctx = await access.context(authUser);
  const filter = scoped(ctx);
  if (query.status !== undefined) filter.status = v.choice(query.status, 'status', ['draft', 'active', 'closed', 'archived']);
  const [plans, total] = await Promise.all([
    GoalPlan.find(filter).sort({ startDate: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    GoalPlan.countDocuments(filter),
  ]);
  return { plans, pagination: pageInfo(page, limit, total) };
}

async function getPlan(authUser, id) {
  const ctx = await access.context(authUser);
  return findPlan(ctx, id);
}

async function updatePlan(authUser, id, body) {
  const data = v.planInput(body);
  const ctx = await access.context(authUser);
  access.requireAdmin(ctx);
  return withPlanLock(ctx, id, async (plan, session) => {
    access.requireAdmin(ctx);
    const next = data.status || plan.status;
    const transitions = { draft: ['draft', 'active'], active: ['active', 'closed'], closed: ['archived'], archived: [] };
    if (!transitions[plan.status].includes(next)) v.fail('Invalid goal plan status transition', 409);
    if (['closed', 'archived'].includes(plan.status) && Object.keys(data).some((key) => key !== 'status')) {
      v.fail('Closed or archived plans cannot be edited', 409);
    }
    if (plan.status !== 'draft' && ('startDate' in data || 'endDate' in data)) v.fail('Plan dates can only change while draft', 409);
    if(['closed','archived'].includes(next)) await require('./completion-context').assertPlanClosureAllowed(ctx.organizationId,plan._id,session);
    Object.assign(plan, data);
    validDates(plan);
    await plan.save({ session });
    return plan;
  });
}

async function validateOwner(ctx, data, session) {
  const employee = await Employee.findById(data.ownerEmployeeId).session(session);
  if (!employee || !belongsToCompany(employee, ctx.organizationId)) v.fail('Owner employee was not found in this organization', 404);
  if (!await User.exists({ employee: employee._id, status: 'active' }).session(session)) v.fail('Goal owner must have an active account');
  if (data.level === 'organization') {
    if (data.teamId) v.fail('Organization goals cannot have a teamId');
    data.teamId = null;
  } else if (data.level === 'team') {
    if (!data.teamId) v.fail('teamId is required for team goals');
    const team = await Team.findOne(scoped(ctx, { _id: data.teamId, status: 'active' })).session(session);
    if (!team) v.fail('Active team was not found', 404);
    if (!access.same(employee.teamId, team._id) && !access.same(team.teamLeadEmployeeId, employee._id)) {
      v.fail('The owner must belong to or lead the selected team');
    }
  } else {
    if (data.teamId && !access.same(data.teamId, employee.teamId)) v.fail('teamId must match the owner employee team');
    data.teamId = employee.teamId || null;
  }
}

async function validateParent(ctx, data, session) {
  if (!data.parentGoalId) return;
  const parent = await findGoal(ctx, data.parentGoalId, session);
  if (!access.same(parent.planId, data.planId)) v.fail('Parent and child goals must belong to the same plan');
  if (['completed', 'cancelled'].includes(parent.status)) v.fail('Cannot cascade from a completed or cancelled goal', 409);
  const valid = parent.level === 'organization' && ['team', 'individual'].includes(data.level)
    || parent.level === 'team' && data.level === 'individual' && access.same(parent.teamId, data.teamId);
  if (!valid) v.fail('Cascade from organization to team/individual, or team to an individual in that team');
  // Parent links and levels are immutable; strict level ordering prevents cycles.
}

async function createGoal(authUser, body) {
  const data = v.goalInput(body, true);
  const ctx = await access.context(authUser);
  return withPlanLock(ctx, data.planId, async (plan, session) => {
    editablePlan(plan);
    await validateOwner(ctx, data, session);
    access.requireManage(ctx, { ...data, organizationId: ctx.organizationId });
    await validateParent(ctx, data, session);
    const [goal] = await Goal.create([{ ...data, organizationId: ctx.organizationId, createdBy: ctx.user._id, historySequence:0,historyCoverage:'complete',historyInitializedAt:new Date() }], { session });
    return { ...plain(goal), progress: 0, keyResults: [] };
  });
}

function goalView(goal, results, plan) {
  return {
    ...plain(goal), progress: v.goalProgress(results), keyResults: results.map(keyView),
    isOverdue: !['completed', 'cancelled'].includes(goal.status) && Date.now() >= new Date(plan.endDate).getTime() + 86400000,
  };
}

async function getGoal(authUser, id) {
  const ctx = await access.context(authUser);
  const goal = await findGoal(ctx, id);
  const [plan, results] = await Promise.all([
    findPlan(ctx, String(goal.planId)),
    KeyResult.find(scoped(ctx, { goalId: goal._id })).sort({ createdAt: 1, _id: 1 }).lean(),
  ]);
  return goalView(goal, results, plan);
}

async function listGoals(authUser, query = {}) {
  const { page, limit } = v.pagination(query);
  const ctx = await access.context(authUser);
  const filter = { ...scoped(ctx), ...access.visibility(ctx) };
  for (const key of ['planId', 'ownerEmployeeId', 'teamId', 'parentGoalId']) {
    if (query[key] !== undefined) filter[key] = v.objectId(query[key], key);
  }
  if (query.level !== undefined) filter.level = v.choice(query.level, 'level', ['organization', 'team', 'individual']);
  if (query.status !== undefined) filter.status = v.choice(query.status, 'status', ['draft', 'active', 'completed', 'cancelled']);
  const [goals, total] = await Promise.all([
    Goal.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Goal.countDocuments(filter),
  ]);
  const ids = goals.map((goal) => goal._id);
  const [results, plans] = goals.length ? await Promise.all([
    KeyResult.find(scoped(ctx, { goalId: { $in: ids } })).sort({ createdAt: 1, _id: 1 }).lean(),
    GoalPlan.find(scoped(ctx, { _id: { $in: goals.map((goal) => goal.planId) } })).lean(),
  ]) : [[], []];
  return { goals: goals.map((goal) => goalView(goal, results.filter((key) => access.same(key.goalId, goal._id)),
    plans.find((plan) => access.same(plan._id, goal.planId)))), pagination: pageInfo(page, limit, total) };
}

async function children(authUser, id, query = {}) {
  const ctx = await access.context(authUser);
  await findGoal(ctx, id);
  return listGoals(authUser, { ...query, parentGoalId: id });
}

async function updateGoal(authUser, id, body) {
  const data = v.goalInput(body);
  const ctx = await access.context(authUser);
  const original = await findGoal(ctx, id);
  access.requireManage(ctx, original);
  return withPlanLock(ctx, String(original.planId), async (plan, session) => {
    editablePlan(plan);
    const goal = await findGoal(ctx, id, session);
    access.requireManage(ctx, goal);
    if (data.status === 'active') v.fail('Use the independent approval activation workflow; legacy activation/reopening is disabled', 409);
    if(data.status==='completed') v.fail('Use the independent completion request and confirmation workflow',409);
    // Restarted Goals cannot bypass versioned definitions or independent approval.
    if (goal.creationMode !== undefined || goal.approval !== undefined || goal.version !== undefined
      || goal.approvalRevision !== undefined || goal.currentSubmissionId !== undefined || goal.approvedSubmissionId !== undefined) {
      v.fail('Restarted Goal lifecycle and material revisions require their approved workflow', 409);
    }
    const next = data.status || goal.status;
    if (['completed', 'cancelled'].includes(goal.status)) {
      if (next !== 'active' || Object.keys(data).length !== 1) v.fail('Reopen the goal with status active before editing', 409);
      if (!ctx.admin && access.same(ctx.employee?._id, goal.ownerEmployeeId)) v.fail('Ask HR or your manager to reopen this goal', 403);
    } else {
      const transitions = { draft: ['draft', 'active', 'cancelled'], active: ['active', 'completed', 'cancelled'] };
      if (!transitions[goal.status].includes(next)) v.fail('Invalid goal status transition', 409);
    }
    if (next === 'active' && plan.status !== 'active') v.fail('Activate the goal plan first', 409);
    const results = await KeyResult.find(scoped(ctx, { goalId: goal._id })).session(session).lean();
    if (next === 'completed' && (!results.length || !results.every(v.achieved))) {
      v.fail('All key results must reach 100% before completing the goal', 409);
    }
    // Historical legacy cancellation must not bypass configured dependencies.
    if (next === 'cancelled') {
      const configured = await Goal.exists({ planId:goal.planId, 'aggregationConfig.children.goalId':goal._id }).session(session);
      if(configured) v.fail('Configured contributor cancellation requires the approved lifecycle workflow',409);
    }
    Object.assign(goal, data);
    await goal.save({ session });
    return goalView(goal, results, plan);
  });
}

// Retained legacy entry points delegate to the sole versioned definition writer.
// Old partial/startValue payloads are rejected; no implicit version or policy is inferred.
function keyResultService() {
  const { createKeyResultsRepository } = require('./key-results.repository');
  const { createKeyResultsService } = require('./key-results.service');
  return createKeyResultsService({ repository: createKeyResultsRepository() });
}
async function createKeyResult(authUser, goalId, body) {
  return keyResultService().add(authUser, goalId, body);
}
async function updateKeyResult(authUser, id, body) {
  // This lookup discovers the owning Goal only; the new writer reauthorizes in its transaction.
  const ctx = await access.context(authUser);
  const { goal } = await findKey(ctx, id);
  return keyResultService().edit(authUser, String(goal._id), id, body);
}

// Retained callers use the same Stage 10 writer. No value/note compatibility
// conversion, implicit revision, manager grant or legacy measurement write.
async function createCheckIn(authUser, id, body) {
  if (body && typeof body === 'object' && Object.hasOwn(body, 'value')) {
    v.fail('Legacy check-in writes are disabled; use the versioned Stage 10 contract', 409);
  }
  require('./check-in.validation').parse(body);
  const ctx = await access.context(authUser);
  const { goal } = await findKey(ctx, id);
  const { createCheckInService } = require('./check-in.service');
  const { createCheckInRepository } = require('./check-in.repository');
  return createCheckInService({ repository: createCheckInRepository() }).submit(authUser, String(goal._id), id, body);
}
async function listCheckIns() {
  v.fail('Use the authorized Stage 10 check-in workspace; legacy private history retrieval is disabled', 409);
}

module.exports = { createPlan, listPlans, getPlan, updatePlan, createGoal, listGoals, getGoal, children, updateGoal,
  createKeyResult, updateKeyResult, createCheckIn, listCheckIns };
