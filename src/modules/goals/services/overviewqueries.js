const mongoose = require('mongoose');
const GoalPlan = require('../models/goalplan');
const Goal = require('../models/goal');
const KeyResult = require('../models/keyresult');
const access = require('./access');
const { fail, goalProgress } = require('./validation');
const { resolveActor, authorizedGoalStages, canCreatePlan, initialApprovalExpression, creationCapabilities } = require('./readaccess');

async function readAuthorizedSnapshot(actor, planId) {
  const plans = await GoalPlan.find({ organizationId: actor.organizationId })
    .select('_id name startDate endDate status').sort({ startDate: -1, _id: -1 }).lean();
  if (planId !== null && !plans.some((plan) => access.same(plan._id, planId))) fail('Plan not available', 404);
  // Aggregations do not cast IDs; build the filter from trusted ObjectIds.
  const goals = await Goal.aggregate([
    ...authorizedGoalStages(actor, planId === null ? { $in: plans.map((plan) => plan._id) } : new mongoose.Types.ObjectId(planId)),
    { $set: { approval: initialApprovalExpression() } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $project: { planId: 1, title: 1, ownerEmployeeId: 1, level: 1, status: 1, owner: 1, approval: 1 } },
  ]);
  // Only preview rows need progress. Totals above still use the complete authorized population.
  const preview = goals.slice(0, 6);
  const results = preview.length ? await KeyResult.find({ organizationId: actor.organizationId,
    goalId: { $in: preview.map((goal) => goal._id) } })
    .select('goalId planId type startValue targetValue currentValue').lean() : [];
  const byGoal = new Map();
  for (const result of results) {
    const key = `${result.planId}:${result.goalId}`;
    if (!byGoal.has(key)) byGoal.set(key, []);
    byGoal.get(key).push(result);
  }
  const previewIds = new Set(preview.map((goal) => String(goal._id)));
  return {
    complete: true,
    plans: plans.map((plan) => ({ id: String(plan._id), title: plan.name,
      startDate: plan.startDate.toISOString().slice(0, 10), endDate: plan.endDate.toISOString().slice(0, 10),
      status: plan.status, canViewDetails: true })),
    goals: goals.map((goal) => ({ id: String(goal._id), planId: String(goal.planId), title: goal.title,
      ownerId: String(goal.ownerEmployeeId), ownerName: `${goal.owner.firstName} ${goal.owner.lastName}`.trim(),
      scope: goal.level, status: goal.status, approval: goal.approval,
      reportedProgress: previewIds.has(String(goal._id)) ? goalProgress(byGoal.get(`${goal.planId}:${goal._id}`) || []) : null,
      verifiedProgress: null, canViewDetails: false })),
    countPlanId: planId,
    pendingDecisions: { approvals: null, verification: null, completion: null },
    access: { createPlan: canCreatePlan(actor), createGoal: creationCapabilities(actor).assign,
      proposeGoal: creationCapabilities(actor).propose,
      decisionPages: { approvals: false, verification: false, completion: false } },
  };
}

module.exports = { resolveActor, readAuthorizedSnapshot };
