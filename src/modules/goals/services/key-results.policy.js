'use strict';
const { view, visible, activeOwner, membership, canAssign, validChain, name } = require('./create-objective.policy');
const { supportedGoal, validDefinition, assertWrite, fail } = require('./key-result.validation');
const same = (a, b) => a != null && b != null && String(a) === String(b);
const numeric = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12 ? value : null;
// Shared read projection; no database reads or writes and no authorization grants.
function projectMeasurements(raw, snapshot, authority = false) {
  const supported = supportedGoal(raw);
  const keys = snapshot.keyResults || [];
  const history = snapshot.history || [];
  const matchingKey = group => keys.find(key => same(key._id, group._id.keyResultId));
  const consistent = (group, key) => !!key && same(group._id.goalId, raw._id) &&
    same(group._id.organizationId, raw.organizationId) && same(group._id.planId, raw.planId);
  const historyKnown = snapshot.historyKnown === true && history.every(group => consistent(group, matchingKey(group))) &&
    keys.every(key => same(key.organizationId, raw.organizationId) && same(key.planId, raw.planId));
  const keyResults = keys.filter(key => same(key.organizationId, raw.organizationId) && same(key.planId, raw.planId)).map(key => {
    const groups = history.filter(group => same(group._id.keyResultId, key._id));
    const measured = groups.some(group => consistent(group, key) && group.count > 0);
    const hasCheckIns = measured ? true : historyKnown && key.checkInCount === 0 && key.currentValue === key.startValue ? false : null;
    const valid = validDefinition(key);
    // A baseline stored in the legacy currentValue field is not a recorded actual.
    const actual = measured && groups.every(group => consistent(group, key)) ? numeric(key.currentValue) : null;
    const progress = !valid ? null : hasCheckIns === false ? 0 : actual === null ? null :
      key.type === 'milestone' ? [0, 1].includes(actual) ? actual * 100 : null :
        Math.max(0, Math.min(100, (actual - key.startValue) / (key.targetValue - key.startValue) * 100));
    return { id: String(key._id), title: typeof key.title === 'string' ? key.title : '', type: valid ? key.type : null,
      baseline: numeric(key.startValue), target: numeric(key.targetValue), unit: typeof key.unit === 'string' && key.unit.trim() ? key.unit : null,
      evidenceRequired: typeof key.evidenceRequired === 'boolean' ? key.evidenceRequired : null,
      hasCheckIns, definitionValid: valid, canEdit: authority, reportedActual: actual, verifiedActual: null,
      reportedProgress: progress, verifiedProgress: null,
      ...(snapshot.verificationMeasurements?.keyById.get(String(key._id)) || {}) };
  });
  const report = supported && raw.status === 'draft' && historyKnown && keyResults.every(key => key.hasCheckIns === false && key.definitionValid) ? 0 :
    keyResults.length && keyResults.every(key => key.reportedProgress !== null) ?
      keyResults.reduce((sum, key) => sum + key.reportedProgress, 0) / keyResults.length : null;
  return { keyResults, historyKnown, reportedProgress: raw.aggregationConfig && raw.status !== 'draft' || raw.aggregationMode && raw.aggregationMode !== 'own_key_results'
    ? snapshot.verificationMeasurements?.reportedProgress ?? null : report };
}
function detailContext(snapshot, goalId) {
  const ctx = view(snapshot);
  if (!['hr', 'admin', 'employee', 'tech_lead', 'department_manager'].includes(ctx.user.role)) fail(403, 'FORBIDDEN', 'Employee authority unavailable.');
  const raw = ctx.get('Goal', goalId);
  const plan = raw && ctx.get('GoalPlan', raw.planId);
  if (!raw || typeof raw.title !== 'string' || !['organization', 'department', 'team', 'individual'].includes(raw.level) ||
    !['draft', 'active', 'completed', 'cancelled'].includes(raw.status) || !plan || !same(plan.organizationId, ctx.organization._id) || !visible(ctx, raw)) {
    fail(404, 'GOAL_UNAVAILABLE', 'Goal unavailable.');
  }
  const owner = ctx.get('Employee', raw.ownerEmployeeId);
  const active = activeOwner(ctx, raw.ownerEmployeeId);
  const units = active && membership(ctx, active, raw.level, raw);
  const authority = !!units && (ctx.admin || canAssign(ctx, raw.level, active, raw) ||
    raw.level !== 'organization' && same(active._id, ctx.employee._id));
  const chain = validChain(ctx, raw, plan._id);
  const supported = supportedGoal(raw);
  const keys = snapshot.keyResults || [];
  const { keyResults, historyKnown, reportedProgress: report } = projectMeasurements(raw, snapshot, authority);
  let parent = null;
  if (raw.parentGoalId) {
    const candidate = ctx.get('Goal', raw.parentGoalId);
    if (candidate && typeof candidate.title === 'string' && same(candidate.planId, raw.planId) && visible(ctx, candidate)) parent = { id: String(candidate._id), title: candidate.title };
  }
  const alignment = parent ? 'aligned' : raw.parentGoalId ? 'unavailable' : raw.level === 'organization' ? 'root' :
    typeof raw.standaloneReason === 'string' && raw.standaloneReason.trim() ? 'standalone' : 'unavailable';
  return { canView: true, canAdd: authority, supported: supported && chain, historyKnown,
    goal: { id: String(raw._id), organizationId: String(raw.organizationId), title: raw.title, description: typeof raw.description === 'string' ? raw.description : '',
      planId: String(plan._id), planTitle: plan.name, planStatus: plan.status, scope: raw.level,
      ownerId: String(owner._id), ownerName: typeof owner.firstName === 'string' && typeof owner.lastName === 'string' ? name(owner) : null, status: raw.status,
      approval: supported ? raw.approval : null, aggregationMode: supported ? raw.aggregationMode : null,
      version: supported ? raw.version : null, reportedProgress: report, verifiedProgress: snapshot.verificationMeasurements?.verifiedProgress ?? null,
      ...(snapshot.verificationMeasurements ? { verificationStatus: snapshot.verificationMeasurements.verificationStatus,
        ...(typeof snapshot.verificationMeasurements.verificationIncomplete === 'boolean' ? {verificationIncomplete:snapshot.verificationMeasurements.verificationIncomplete} : {}) } : {}),
      approvalRevision: raw.approvalRevision, currentSubmissionId: raw.currentSubmissionId,
      approvedVersion: raw.approvedVersion, approvedSubmissionId: raw.approvedSubmissionId,
      alignment, standaloneReason: alignment === 'standalone' ? raw.standaloneReason : null },
    authorizedParent: parent, keyResults, actorUserId: String(ctx.user._id), dependencies: [...ctx.dependencies.values(), ...keys.map(key => ({ model: 'KeyResult', id: key._id }))] };
}
function authorizeDetailWrite(snapshot, query) {
  const context = detailContext(snapshot, query.goalId);
  assertWrite(context, query.goalId, query.krId, query.expectedVersion);
  return { dependencies: context.dependencies };
}
module.exports = { detailContext, authorizeDetailWrite, projectMeasurements };
