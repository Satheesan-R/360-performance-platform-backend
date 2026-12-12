'use strict';
const mongoose = require('mongoose');
const models = {
  Goal: require('../models/goal'), GoalPlan: require('../models/goalplan'), KeyResult: require('../models/keyresult'),
  GoalCheckIn: require('../models/goalcheckin'), User: require('../../auth/models/usermodel'),
  Employee: require('../../auth/models/employee'), Department: require('../../organization/models/department'),
  Team: require('../../organization/models/team'),
};
const readAccess = require('./readaccess');
const { withReadContext } = require('./alignment.repository');
const { view, visible, creationOptions } = require('./create-objective.policy');
const { projectMeasurements } = require('./key-results.policy');
const { fail, invalid } = require('./my-goals.service');
const same = (a, b) => a != null && b != null && String(a) === String(b);
const objectId = value => new mongoose.Types.ObjectId(String(value));
const uniqueIds = values => [...new Map(values.filter(value => value != null).map(value => {
  if (!mongoose.isObjectIdOrHexString(value)) invalid();
  return [String(value), objectId(value)];
})).values()];
const teamFields = '_id organizationId name status departmentId teamLeadEmployeeId';
const departmentFields = '_id organizationId name status headEmployeeId';
function policySnapshot(context, teams = context.teams, departments = context.departments) {
  const actor = context.actor;
  return { organization: { _id: actor.organizationId, status: actor.organizationStatus }, userId: actor.user._id,
    User: [actor.user], Employee: [actor.employee], Team: teams, Department: departments, GoalPlan: context.rawPlans, Goal: [] };
}
function assertOwned(raw, context) {
  if (!raw || ![raw._id, raw.organizationId, raw.planId, raw.ownerEmployeeId].every(value => mongoose.isObjectIdOrHexString(value))
    || !same(raw.organizationId, context.organizationId) || !same(raw.ownerEmployeeId, context.employeeId)
    || !context.plans.some(plan => same(plan.id, raw.planId))
    || raw.parentGoalId != null && !mongoose.isObjectIdOrHexString(raw.parentGoalId)) invalid();
}
function createTrustedAdapters() {
  const { Goal, GoalPlan, KeyResult, GoalCheckIn, User, Employee, Department, Team } = models;
  return {
    Goal, withReadContext,
    async loadPersonalContext(auth, session) {
      let actor;
      try { actor = await readAccess.resolveActor({ user: auth }, session); }
      catch (error) {
        if ([403, 409].includes(error.statusCode)) fail(403, 'FORBIDDEN', 'Personal workspace unavailable');
        throw error;
      }
      // Canonical User.employee can stand alone for compatible legacy mappings.
      // Any competing account or reciprocal Employee link makes the identity ambiguous.
      const accounts = await User.find({ employee: actor.employee._id }).select('_id').limit(2).session(session).lean();
      const reverseLinks = await Employee.find({ user: actor.user._id }).select('_id').limit(2).session(session).lean();
      if (accounts.length !== 1 || !same(accounts[0]._id, actor.user._id)
        || reverseLinks.length > 1 || reverseLinks.length === 1 && !same(reverseLinks[0]._id, actor.employee._id)) {
        fail(403, 'FORBIDDEN', 'Personal workspace unavailable');
      }
      const scope = readAccess.planReadFilter(actor);
      if (!scope) fail(403, 'FORBIDDEN', 'Personal workspace unavailable');
      const rawPlans = await GoalPlan.find(scope).select('_id organizationId name status')
        .sort({ name: 1, _id: 1 }).collation({ locale: 'simple' }).session(session).lean();
      const teams = actor.employee.teamId ? await Team.find({ ...scope, _id: actor.employee.teamId })
        .select(teamFields).session(session).lean() : [];
      const departmentIds = uniqueIds([actor.employee.departmentId, ...teams.map(team => team.departmentId)]);
      const departments = departmentIds.length ? await Department.find({ ...scope, _id: { $in: departmentIds } })
        .select(departmentFields).session(session).lean() : [];
      const context = { allowed: true, actor, employeeId: String(actor.employee._id),
        employeeName: [actor.employee.firstName, actor.employee.lastName].filter(value => typeof value === 'string').join(' ').trim(),
        organizationId: String(actor.organizationId), rawPlans, teams, departments,
        plans: rawPlans.map(plan => ({ id: String(plan._id), title: plan.name, status: plan.status, organizationId: String(plan.organizationId) })) };
      const options = creationOptions(policySnapshot(context), { mode: 'propose', planId: '', scope: 'individual',
        ownerId: '', departmentId: '', teamId: '' });
      context.canPropose = options.access.propose === true && options.plans.length > 0;
      return context;
    },
    async ownedAccessFilter(auth, context) {
      const scope = readAccess.planReadFilter(context.actor);
      if (!scope || !same(scope.organizationId, context.organizationId) || !same(context.actor.employee._id, context.employeeId)) {
        fail(403, 'FORBIDDEN', 'Personal workspace unavailable');
      }
      return { ...scope, ownerEmployeeId: objectId(context.employeeId), ...readAccess.goalVisibility(context.actor) };
    },
    async mapAuthorizedGoals(docs, auth, context, session) {
      for (const raw of docs) assertOwned(raw, context);
      const scope = { organizationId: objectId(context.organizationId) };
      const teamIds = uniqueIds(docs.map(goal => goal.teamId)).filter(id => !context.teams.some(team => same(team._id, id)));
      const teams = [...context.teams, ...(teamIds.length ? await Team.find({ ...scope, _id: { $in: teamIds } })
        .select(teamFields).session(session).lean() : [])];
      const departmentIds = uniqueIds([...docs.map(goal => goal.departmentId), ...teams.map(team => team.departmentId)])
        .filter(id => !context.departments.some(department => same(department._id, id)));
      const departments = [...context.departments, ...(departmentIds.length ? await Department.find({ ...scope, _id: { $in: departmentIds } })
        .select(departmentFields).session(session).lean() : [])];
      const policy = view(policySnapshot(context, teams, departments));
      const pairs = docs.map(goal => ({ ...scope, goalId: goal._id, planId: goal.planId }));
      const keys = pairs.length ? await KeyResult.find({ $or: pairs })
        .select('_id organizationId goalId planId title type startValue targetValue currentValue unit evidenceRequired checkInCount')
        .sort({ createdAt: 1, _id: 1 }).session(session).lean() : [];
      const goalById = new Map(docs.map(goal => [String(goal._id), goal])), keyIds = new Set();
      for (const key of keys) {
        const goal = goalById.get(String(key.goalId));
        if (!mongoose.isObjectIdOrHexString(key._id) || keyIds.has(String(key._id)) || !goal
          || !same(key.organizationId, goal.organizationId) || !same(key.planId, goal.planId)) invalid();
        keyIds.add(String(key._id));
      }
      // Only relationship/count metadata is read; no notes, evidence, comments or history payload.
      const history = docs.length ? await GoalCheckIn.aggregate([
        { $match: { ...scope, planId: { $in: uniqueIds(docs.map(goal => goal.planId)) }, $or: [
          { goalId: { $in: docs.map(goal => goal._id) } }, { keyResultId: { $in: keys.map(key => key._id) } },
        ] } },
        { $group: { _id: { keyResultId: '$keyResultId', goalId: '$goalId', organizationId: '$organizationId', planId: '$planId' }, count: { $sum: 1 } } },
      ]).session(session) : [];
      const verified = await require('./measurement-context').loadSummaries(docs, session);
      const parentIds = uniqueIds(docs.map(goal => goal.parentGoalId));
      let parents = [];
      if (parentIds.length) {
        const stages = readAccess.authorizedGoalStages(context.actor, { $in: uniqueIds(docs.map(goal => goal.planId)) });
        stages[0] = { $match: { $and: [stages[0].$match, { _id: { $in: parentIds } }] } };
        parents = await Goal.aggregate([...stages,
          { $project: { title: 1, organizationId: 1, planId: 1, level: 1 } },
        ]).session(session);
      }
      const parentById = new Map(parents.map(parent => [String(parent._id), parent]));
      return docs.map(raw => {
        const goalKeys = keys.filter(key => same(key.goalId, raw._id));
        const ids = new Set(goalKeys.map(key => String(key._id)));
        const goalHistory = history.filter(group => same(group._id.goalId, raw._id) || ids.has(String(group._id.keyResultId)));
        const measurement = projectMeasurements(raw, { keyResults: goalKeys, history: goalHistory, historyKnown: true, verificationMeasurements: verified.get(String(raw._id)) });
        const supportedKeys = measurement.historyKnown && measurement.keyResults.every(key => key.definitionValid);
        const parent = parentById.get(String(raw.parentGoalId));
        return { id: String(raw._id), organizationId: String(raw.organizationId), ownerId: String(raw.ownerEmployeeId),
          title: raw.title, description: raw.description ?? '', planId: String(raw.planId), scope: raw.level, status: raw.status,
          approval: raw.approvalValue ?? null, aggregationMode: raw.aggregationMode,
          reportedProgress: supportedKeys ? measurement.reportedProgress : null, verifiedProgress: verified.get(String(raw._id))?.verifiedProgress ?? null,
          ...(verified.has(String(raw._id)) ? { verificationStatus: verified.get(String(raw._id)).verificationStatus, ...(typeof verified.get(String(raw._id)).verificationIncomplete === 'boolean' ? {verificationIncomplete:verified.get(String(raw._id)).verificationIncomplete} : {}) } : {}),
          canViewDetails: visible(policy, raw), parentId: raw.parentGoalId == null ? null : String(raw.parentGoalId),
          standaloneReason: raw.standaloneReason,
          authorizedParent: parent ? { id: String(parent._id), title: parent.title, planId: String(parent.planId),
            organizationId: String(parent.organizationId), scope: parent.level } : null,
          keyResults: supportedKeys ? measurement.keyResults : null };
      });
    },
  };
}
function createMyGoalsRepository(adapters = createTrustedAdapters()) {
  const { Goal, loadPersonalContext, ownedAccessFilter, mapAuthorizedGoals, withReadContext: read } = adapters;
  if (typeof Goal?.aggregate !== 'function' || [loadPersonalContext, ownedAccessFilter, mapAuthorizedGoals, read].some(fn => typeof fn !== 'function')) {
    throw new TypeError('Trusted models and all personal Goal adapters required');
  }
  return {
    loadOwnedContext(auth, query) {
      return read(async session => {
        if (!session) fail(503, 'READ_CONTEXT_UNAVAILABLE', 'Consistent Goal read context unavailable');
        const context = await loadPersonalContext(auth, session);
        if (!context || context.allowed !== true || !mongoose.isObjectIdOrHexString(context.employeeId)
          || !mongoose.isObjectIdOrHexString(context.organizationId) || !Array.isArray(context.plans)) {
          fail(403, 'FORBIDDEN', 'Personal workspace unavailable');
        }
        if (query.planId && !context.plans.some(plan => plan.id === query.planId)) fail(404, 'PLAN_UNAVAILABLE', 'Goal Plan unavailable');
        const predicate = await ownedAccessFilter(auth, context, session);
        if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate) || !Object.keys(predicate).length) {
          fail(403, 'FORBIDDEN', 'Personal workspace unavailable');
        }
        const planIds = uniqueIds(context.plans.map(plan => plan.id));
        if (context.plans.some(plan => !same(plan.organizationId, context.organizationId))) invalid();
        const mandatory = { organizationId: objectId(context.organizationId), ownerEmployeeId: objectId(context.employeeId), planId: { $in: planIds } };
        const stages = readAccess.authorizedGoalStages(context.actor, { $in: planIds });
        stages[0] = { $match: { $and: [mandatory, predicate, stages[0].$match] } };
        const match = {};
        if (query.planId) match.planId = objectId(query.planId);
        if (query.status !== 'all') match.status = query.status;
        if (query.search) match.title = { $regex: query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
        const [result] = await Goal.aggregate([...stages,
          { $set: { approvalValue: readAccess.initialApprovalExpression() } },
          { $facet: {
            summary: [{ $group: { _id: null, total: { $sum: 1 },
              active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
              completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
              pending: { $sum: { $cond: [{ $eq: ['$approvalValue', 'pending'] }, 1, 0] } },
              unknownApproval: { $sum: { $cond: [{ $eq: ['$approvalValue', null] }, 1, 0] } },
              invalid: { $sum: { $cond: [{ $and: [
                { $in: ['$level', ['organization', 'department', 'team', 'individual']] },
                { $in: ['$status', ['draft', 'active', 'completed', 'cancelled']] },
                { $eq: [{ $type: '$_id' }, 'objectId'] }, { $eq: [{ $type: '$title' }, 'string'] },
              ] }, 0, 1] } },
            } }],
            total: [{ $match: match }, { $count: 'count' }],
            goals: [{ $match: match }, { $sort: { title: 1, _id: 1 } }, { $skip: (query.page - 1) * query.limit }, { $limit: query.limit },
              { $project: { title: 1, description: 1, organizationId: 1, planId: 1, level: 1, ownerEmployeeId: 1,
                departmentId: 1, teamId: 1, parentGoalId: 1, standaloneReason: 1, status: 1, approval: 1, approvalValue: 1,
                creationMode: 1, createdByEmployeeId: 1, aggregationMode: 1, aggregationConfig: 1, verificationIncomplete: 1, version: 1, checkInRevision: 1, verifiedProgress: 1, verificationStatus: 1 } }],
          } },
        ]).collation({ locale: 'simple' }).session(session).exec();
        if (!result || !Array.isArray(result.goals) || !Array.isArray(result.summary) || !Array.isArray(result.total)) invalid();
        const counts = result.summary[0] || { total: 0, active: 0, completed: 0, pending: 0, unknownApproval: 0, invalid: 0 };
        if (counts.invalid) invalid();
        for (const raw of result.goals) assertOwned(raw, context);
        const goals = await mapAuthorizedGoals(result.goals, auth, context, session);
        if (!Array.isArray(goals) || goals.length !== result.goals.length || new Set(goals.map(goal => goal?.id)).size !== goals.length
          || result.goals.some((raw, index) => goals[index]?.id !== String(raw._id)
            || goals[index].ownerId !== String(raw.ownerEmployeeId) || goals[index].organizationId !== String(raw.organizationId)
            || goals[index].planId !== String(raw.planId))) invalid();
        return { ...context, complete: true, query, goals, total: result.total[0]?.count ?? 0,
          summary: { total: counts.total, active: counts.active, completed: counts.completed,
            pendingApproval: counts.unknownApproval > 0 ? null : counts.pending } };
      });
    },
  };
}
module.exports = { createMyGoalsRepository, createTrustedAdapters };
