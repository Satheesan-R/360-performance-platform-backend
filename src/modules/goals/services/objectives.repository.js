const mongoose = require('mongoose');
const GoalModel = require('../models/goal');
const GoalPlanModel = require('../models/goalplan');
const KeyResultModel = require('../models/keyresult');
const readAccess = require('./readaccess');
const { fail, reportedGoalProgress } = require('./validation');

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Dependencies are module-owned server policy and models, never request parameters.
function createObjectivesRepository({ Goal = GoalModel, GoalPlan = GoalPlanModel, KeyResult = KeyResultModel,
  policy = readAccess } = {}) {
  const scopeFor = (actor) => {
    const scope = policy.planReadFilter(actor);
    if (!scope || Array.isArray(scope) || !mongoose.isObjectIdOrHexString(scope.organizationId)
      || String(scope.organizationId) !== String(actor?.organizationId)) return null;
    return scope;
  };
  const canRead = (actor) => Boolean(scopeFor(actor));
  return {
    canRead, isValidId: mongoose.isObjectIdOrHexString,
    async listAuthorized(actor, query) {
      const scope = scopeFor(actor);
      if (!scope) fail('Goal read scope unavailable', 403);
      // Independent complete Plan options. Missing/foreign/null-org associations never enter the Goal population.
      const plans = await GoalPlan.find(scope).select('_id name').sort({ name: 1, _id: 1 })
        .collation({ locale: 'simple' }).lean();
      const matched = {};
      if (query.planId !== 'all') matched.planId = new mongoose.Types.ObjectId(query.planId);
      if (query.scope !== 'all') matched.level = query.scope;
      if (query.status !== 'all') matched.status = query.status;
      if (query.approval !== 'all') matched.approval = query.approval === 'unavailable' ? null : query.approval;
      if (query.search) {
        const literal = { $regex: escapeRegex(query.search), $options: 'i' };
        matched.$or = [{ title: literal }, { ownerName: literal }];
      }
      const [result] = await Goal.aggregate([
        ...policy.authorizedGoalStages(actor, { $in: plans.map((plan) => plan._id) }),
        { $set: { approval: readAccess.initialApprovalExpression() } },
        { $set: { ownerName: { $trim: { input: { $concat: [
          { $ifNull: ['$owner.firstName', ''] }, ' ', { $ifNull: ['$owner.lastName', ''] },
        ] } } } } },
        { $facet: {
          summary: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          objectives: [{ $match: matched }, { $sort: { title: 1, _id: 1 } },
            { $skip: (query.page - 1) * query.limit }, { $limit: query.limit },
            { $project: { title: 1, description: 1, planId: 1, level: 1, ownerName: 1, status: 1, approval: 1, organizationId: 1, ownerEmployeeId: 1, version: 1, checkInRevision: 1, aggregationConfig: 1, aggregationMode: 1, verificationIncomplete: 1, verifiedProgress: 1, verificationStatus: 1 } }],
          total: [{ $match: matched }, { $count: 'count' }],
        } },
      ]).collation({ locale: 'simple' });
      const summary = { total: 0, active: 0, draft: 0, completed: 0, cancelled: 0 };
      for (const row of result.summary) {
        if (row._id === 'total' || !Object.hasOwn(summary, row._id)) throw new Error('Unmapped Goal status');
        summary[row._id] = row.count;
        summary.total += row.count;
      }
      // A bounded KR read for the page, not one query per Objective. Counts never use this page.
      const rows = result.objectives;
      const results = rows.length ? await KeyResult.find({ ...scope,
        goalId: { $in: rows.map((goal) => goal._id) }, planId: { $in: rows.map((goal) => goal.planId) } })
        .select('goalId planId type startValue targetValue currentValue').lean() : [];
      const byGoal = new Map();
      for (const key of results) {
        const id = `${key.planId}:${key.goalId}`;
        if (!byGoal.has(id)) byGoal.set(id, []);
        byGoal.get(id).push(key);
      }
      const verified = await require('./measurement-context').loadSummaries(rows);
      return { plans: plans.map((plan) => ({ id: String(plan._id), title: plan.name })), summary,
        total: result.total[0]?.count ?? 0,
        objectives: rows.map((goal) => ({ id: String(goal._id), title: goal.title, description: goal.description,
          planId: String(goal.planId), scope: goal.level, ownerName: goal.ownerName, status: goal.status,
          approval: goal.approval, reportedProgress: goal.aggregationConfig && goal.status !== 'draft' || goal.aggregationMode && goal.aggregationMode !== 'own_key_results' ? verified.get(String(goal._id))?.reportedProgress ?? null : reportedGoalProgress(byGoal.get(`${goal.planId}:${goal._id}`) || []),
          verifiedProgress: verified.get(String(goal._id))?.verifiedProgress ?? null,
          ...(verified.has(String(goal._id)) ? { verificationStatus: verified.get(String(goal._id)).verificationStatus, ...(typeof verified.get(String(goal._id)).verificationIncomplete === 'boolean' ? {verificationIncomplete:verified.get(String(goal._id)).verificationIncomplete} : {}) } : {}), canViewDetails: true })),
        access: readAccess.creationCapabilities(actor),
      };
    },
  };
}

module.exports = { createObjectivesRepository };
