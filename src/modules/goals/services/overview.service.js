// Projects only complete, server-authorized snapshots. This is not an access policy.
class OverviewError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

const decisionKeys = ['approvals', 'verification', 'completion'];
const scopes = new Set(['organization', 'department', 'team', 'individual']);
const statuses = new Set(['draft', 'active', 'completed', 'cancelled']);
const planStatuses = new Set(['draft', 'active', 'closed', 'archived']);
const approvals = new Set(['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected']);
const id = (value) => typeof value === 'string' && value.trim().length > 0;
const text = (value) => typeof value === 'string';
const percentage = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
function count(value) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new OverviewError(500, 'Invalid dashboard count');
  return value;
}

function buildOverview({ employeeId, planId = null, snapshot, limit = 6 }) {
  if (!id(employeeId)) throw new OverviewError(403, 'Employee identity unavailable');
  if (!snapshot || snapshot.complete !== true || !Array.isArray(snapshot.plans) || !Array.isArray(snapshot.goals)) {
    throw new OverviewError(503, 'Complete authorized dashboard data unavailable');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new OverviewError(500, 'Invalid preview limit');
  if (planId !== null && !id(planId)) throw new OverviewError(400, 'Invalid Plan selection');
  const plans = snapshot.plans.map((plan) => {
    if (!id(plan.id) || !text(plan.title) || !text(plan.startDate) || !text(plan.endDate) || !planStatuses.has(plan.status)) {
      throw new OverviewError(500, 'Invalid Plan record');
    }
    return { id: plan.id, title: plan.title, startDate: plan.startDate, endDate: plan.endDate,
      status: plan.status, canViewDetails: plan.canViewDetails === true };
  });
  const planIds = new Set(plans.map((plan) => plan.id));
  if (planIds.size !== plans.length) throw new OverviewError(500, 'Duplicate Plan records');
  if (planId !== null && !planIds.has(planId)) throw new OverviewError(404, 'Plan not available');
  const seen = new Set();
  const all = snapshot.goals.map((goal) => {
    if (!id(goal.id) || seen.has(goal.id) || !id(goal.ownerId) || !planIds.has(goal.planId)
      || !text(goal.title) || !text(goal.ownerName) || !scopes.has(goal.scope) || !statuses.has(goal.status)) {
      throw new OverviewError(500, 'Invalid authorized Goal record');
    }
    seen.add(goal.id);
    return { id: goal.id, planId: goal.planId, title: goal.title, ownerName: goal.ownerName, ownerId: goal.ownerId,
      scope: goal.scope, status: goal.status, approval: approvals.has(goal.approval) ? goal.approval : null,
      reportedProgress: percentage(goal.reportedProgress), verifiedProgress: percentage(goal.verifiedProgress),
      ...(goal.verificationStatus ? { verificationStatus: goal.verificationStatus, ...(typeof goal.verificationIncomplete === 'boolean' ? {verificationIncomplete:goal.verificationIncomplete} : {}) } : {}),
      canViewDetails: goal.canViewDetails === true };
  });
  const visible = all.filter((goal) => planId === null || goal.planId === planId);
  const measured = visible.filter(goal => goal.verificationStatus !== 'unverified').map((goal) => goal.verifiedProgress).filter((value) => value !== null);
  if (snapshot.countPlanId !== planId) throw new OverviewError(500, 'Pending count context mismatch');
  const pendingDecisions = Object.fromEntries(decisionKeys.map((key) => [key, count(snapshot.pendingDecisions?.[key])]));
  const access = {
    createPlan: snapshot.access?.createPlan === true, createGoal: snapshot.access?.createGoal === true,
    proposeGoal: snapshot.access?.proposeGoal === true,
    decisionPages: Object.fromEntries(decisionKeys.map((key) => [key, snapshot.access?.decisionPages?.[key] === true])),
  };
  return { selectedPlanId: planId, plans, goals: visible.slice(0, limit).map(({ ownerId, ...row }) => row),
    summary: { visibleObjectives: visible.length,
      myActiveGoals: visible.filter((goal) => goal.ownerId === employeeId && goal.status === 'active').length,
      averageVerifiedProgress: measured.length ? measured.reduce((sum, value) => sum + value, 0) / measured.length : null,
      verifiedSampleSize: measured.length, pendingDecisions }, access };
}

module.exports = { buildOverview, OverviewError };
