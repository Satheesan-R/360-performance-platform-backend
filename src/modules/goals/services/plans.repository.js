const mongoose = require('mongoose');
const GoalPlanModel = require('../models/goalplan');
const GoalModel = require('../models/goal');
const readAccess = require('./readaccess');
const { fail } = require('./validation');
const { validateCreate } = require('./create-plan.validation');

const fields = { name: 1, description: 1, startDate: 1, endDate: 1, status: 1,
  approvalRequired: 1, graceDays: 1, version: 1 };
const emptySummary = () => ({ total: 0, draft: 0, active: 0, closed: 0, archived: 0 });
const emptyList = () => ({ plans: [], summary: emptySummary(), total: 0 });
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Injection is for server dependencies/tests, never request-provided filters.
function createPlansRepository({ GoalPlan = GoalPlanModel, Goal = GoalModel,
  planReadFilter = readAccess.planReadFilter, authorizedGoalStages = readAccess.authorizedGoalStages } = {}) {
  async function scope(actor) {
    const filter = await planReadFilter(actor);
    if (!filter || typeof filter !== 'object' || Array.isArray(filter) || !Object.keys(filter).length) return null;
    return filter;
  }
  async function objectiveCounts(actor, docs) {
    if (!docs.length) return new Map();
    const counts = await Goal.aggregate([
      ...authorizedGoalStages(actor, { $in: docs.map((doc) => doc._id) }),
      { $group: { _id: '$planId', count: { $sum: 1 } } },
    ]);
    return new Map(counts.map((row) => [String(row._id), row.count]));
  }
  function mapPlan(doc, counts) {
    return { id: String(doc._id), title: doc.name, description: doc.description ?? '',
      startDate: doc.startDate.toISOString().slice(0, 10), endDate: doc.endDate.toISOString().slice(0, 10),
      status: doc.status, visibleObjectives: counts.get(String(doc._id)) ?? 0, canViewDetails: true,
      approvalRequired: typeof doc.approvalRequired === 'boolean' ? doc.approvalRequired : null,
      graceDays: Number.isSafeInteger(doc.graceDays) && doc.graceDays >= 0 && doc.graceDays <= 365 ? doc.graceDays : null,
      version: Number.isSafeInteger(doc.version) && doc.version >= 1 ? doc.version : null };
  }
  return {
    isValidId: mongoose.isObjectIdOrHexString,
    canCreate: readAccess.canCreatePlan,
    async insertDraft(actor, draft) {
      if (!readAccess.canCreatePlan(actor)) fail('Plan creation is not permitted', 403);
      const input = validateCreate(draft);
      const doc = await GoalPlan.create({
        name: input.title, description: input.description,
        startDate: new Date(`${input.startDate}T00:00:00.000Z`),
        endDate: new Date(`${input.endDate}T00:00:00.000Z`),
        approvalRequired: true, graceDays: input.graceDays, version: 1, status: 'draft',
        organizationId: actor.organizationId, createdBy: actor.user._id,
      });
      // New ID, one insert, no associated records. No post-write query is needed.
      return mapPlan(doc, new Map());
    },
    async listAuthorized(actor, query) {
      const filter = await scope(actor);
      if (!filter) return emptyList();
      const matched = {};
      if (query.status !== 'all') matched.status = query.status;
      if (query.search) {
        const literal = { $regex: escapeRegex(query.search), $options: 'i' };
        matched.$or = [{ name: literal }, { description: literal }];
      }
      const [result] = await GoalPlan.aggregate([
        { $match: filter },
        { $facet: {
          summary: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          plans: [{ $match: matched }, { $sort: { name: 1, _id: 1 } },
            { $skip: (query.page - 1) * query.limit }, { $limit: query.limit }, { $project: fields }],
          total: [{ $match: matched }, { $count: 'count' }],
        } },
      ]).collation({ locale: 'simple' });
      const summary = emptySummary();
      for (const row of result.summary) {
        if (!Object.hasOwn(summary, row._id) || row._id === 'total') throw new Error('Unmapped Plan status');
        summary[row._id] = row.count;
        summary.total += row.count;
      }
      const counts = await objectiveCounts(actor, result.plans);
      return { plans: result.plans.map((doc) => mapPlan(doc, counts)), summary, total: result.total[0]?.count ?? 0 };
    },
    async findAuthorized(actor, id) {
      const filter = await scope(actor);
      if (!filter) return null;
      const doc = await GoalPlan.findOne({ $and: [filter, { _id: id }] }).select(fields).lean().exec();
      if (!doc) return null;
      const counts = await objectiveCounts(actor, [doc]);
      return mapPlan(doc, counts);
    },
  };
}

module.exports = { createPlansRepository };
