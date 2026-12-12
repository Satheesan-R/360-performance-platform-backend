'use strict';
const mongoose = require('mongoose');
const scopes = ['organization', 'department', 'team', 'individual'];
const statuses = ['draft', 'active', 'completed', 'cancelled'];
const approvals = ['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected'];
const aggregations = ['own_key_results', 'children_only', 'blended'];
class MyGoalsError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.statusCode = status; this.code = code; }
}
const fail = (status, code, message) => { throw new MyGoalsError(status, code, message); };
const invalid = () => fail(500, 'INVALID_GOAL_DATA', 'Personal Goal data unavailable');
const validId = value => typeof value === 'string' && mongoose.isObjectIdOrHexString(value);
const pct = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
const numeric = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12 ? value : null;
function parseQuery(raw = {}) {
  const bad = () => fail(400, 'INVALID_QUERY', 'Invalid personal Goal query');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !['search', 'planId', 'status', 'page', 'limit'].includes(key))) bad();
  const text = (key, fallback, max) => {
    const value = raw[key] === undefined ? fallback : raw[key];
    if (typeof value !== 'string' || value.length > max) bad();
    return value;
  };
  const integer = (key, fallback, max) => {
    const value = text(key, String(fallback), 6);
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) bad();
    return Number(value);
  };
  const search = text('search', '', 160).trim(), planId = text('planId', '', 24), status = text('status', 'all', 20);
  if (planId && !validId(planId) || !['all', ...statuses].includes(status)) bad();
  return { search, planId: planId.toLowerCase(), status, page: integer('page', 1, 10000), limit: integer('limit', 6, 50) };
}
function projectKR(key) {
  if (!key || !validId(key.id) || typeof key.title !== 'string' || !key.title.trim()
    || !['increase', 'decrease', 'milestone'].includes(key.type) || numeric(key.baseline) === null || numeric(key.target) === null
    || typeof key.unit !== 'string' || !key.unit.trim() || typeof key.evidenceRequired !== 'boolean'
    || (key.type === 'increase' ? key.target <= key.baseline : key.type === 'decrease' ? key.target >= key.baseline
      : key.baseline !== 0 || key.target !== 1 || key.unit !== 'completion')) invalid();
  return { id: key.id, title: key.title, type: key.type, baseline: key.baseline, target: key.target, unit: key.unit,
    evidenceRequired: key.evidenceRequired, reportedActual: numeric(key.reportedActual), verifiedActual: key.verificationStatus ? numeric(key.verifiedActual) : null,
    reportedProgress: pct(key.reportedProgress), verifiedProgress: key.verificationStatus ? pct(key.verifiedProgress) : null,
    ...(key.verificationStatus ? { verificationStatus: key.verificationStatus } : {}) };
}
function projectGoal(goal, context, plans) {
  if (!goal || !validId(goal.id) || goal.ownerId !== context.employeeId || goal.organizationId !== context.organizationId
    || !plans.has(goal.planId) || !scopes.includes(goal.scope) || !statuses.includes(goal.status)
    || typeof goal.title !== 'string' || !goal.title.trim() || typeof goal.description !== 'string'
    || goal.parentId != null && !validId(goal.parentId)) invalid();
  const plan = plans.get(goal.planId);
  let parent = null, alignment = 'unavailable';
  if (goal.parentId == null) {
    if (goal.scope === 'organization') alignment = 'root';
    else if (typeof goal.standaloneReason === 'string' && goal.standaloneReason.trim()) alignment = 'standalone';
  } else if (goal.authorizedParent) {
    const candidate = goal.authorizedParent;
    if (candidate.id === goal.parentId && candidate.id !== goal.id && candidate.planId === goal.planId
      && candidate.organizationId === context.organizationId && scopes.includes(candidate.scope)
      && scopes.indexOf(candidate.scope) < scopes.indexOf(goal.scope) && typeof candidate.title === 'string' && candidate.title.trim()) {
      parent = { id: candidate.id, title: candidate.title }; alignment = 'aligned';
    }
  }
  if (goal.keyResults !== null && !Array.isArray(goal.keyResults)) invalid();
  const keyResults = goal.keyResults === null ? null : goal.keyResults.map(projectKR);
  if (keyResults && new Set(keyResults.map(key => key.id)).size !== keyResults.length) invalid();
  return { id: goal.id, title: goal.title, description: goal.description, planId: goal.planId, planTitle: plan.title,
    planStatus: plan.status, scope: goal.scope, ownerId: goal.ownerId, ownerName: context.employeeName, status: goal.status,
    approval: approvals.includes(goal.approval) ? goal.approval : null, reportedProgress: pct(goal.reportedProgress),
    verifiedProgress: goal.verificationStatus ? pct(goal.verifiedProgress) : null,
    ...(goal.verificationStatus ? { verificationStatus: goal.verificationStatus, ...(typeof goal.verificationIncomplete === 'boolean' ? {verificationIncomplete:goal.verificationIncomplete} : {}) } : {}), canViewDetails: goal.canViewDetails === true, parent, alignment,
    aggregationMode: aggregations.includes(goal.aggregationMode) ? goal.aggregationMode : null, keyResults };
}
function createMyGoalsService(repository) {
  if (typeof repository?.loadOwnedContext !== 'function') throw new TypeError('Trusted personal Goal repository required');
  return {
    async list(actor, raw) {
      if (!actor || actor.purpose || !validId(actor.id)) fail(401, 'UNAUTHENTICATED', 'Authentication required');
      const query = parseQuery(raw), context = await repository.loadOwnedContext(actor, query);
      if (!context || context.allowed !== true || !validId(context.employeeId) || !validId(context.organizationId)
        || typeof context.employeeName !== 'string' || !context.employeeName.trim()) fail(403, 'FORBIDDEN', 'Personal workspace unavailable');
      if (context.complete !== true || !Array.isArray(context.plans) || !Array.isArray(context.goals)
        || !context.query || Object.keys(query).some(key => context.query[key] !== query[key])) {
        fail(409, 'DATA_INCOMPLETE', 'Complete personal Goal data unavailable');
      }
      const plans = new Map();
      for (const plan of context.plans) {
        if (!plan || !validId(plan.id) || plans.has(plan.id) || plan.organizationId !== context.organizationId
          || typeof plan.title !== 'string' || !plan.title.trim() || !['draft', 'active', 'closed', 'archived'].includes(plan.status)) invalid();
        plans.set(plan.id, plan);
      }
      if (query.planId && !plans.has(query.planId)) fail(404, 'PLAN_UNAVAILABLE', 'Goal Plan unavailable');
      const summary = context.summary;
      if (!summary || !['total', 'active', 'completed'].every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0)
        || summary.active + summary.completed > summary.total || !(summary.pendingApproval === null
          || Number.isSafeInteger(summary.pendingApproval) && summary.pendingApproval >= 0 && summary.pendingApproval <= summary.total)
        || !Number.isSafeInteger(context.total) || context.total < 0 || context.total > summary.total) invalid();
      const expected = Math.min(query.limit, Math.max(0, context.total - (query.page - 1) * query.limit));
      if (context.goals.length !== expected) fail(409, 'DATA_INCOMPLETE', 'Complete personal Goal page unavailable');
      const goals = context.goals.map(goal => projectGoal(goal, context, plans));
      if (new Set(goals.map(goal => goal.id)).size !== goals.length) invalid();
      return { self: { id: context.employeeId, name: context.employeeName }, goals,
        plans: [...plans.values()].map(plan => ({ id: plan.id, title: plan.title })),
        summary: { total: summary.total, active: summary.active, pendingApproval: summary.pendingApproval, completed: summary.completed },
        pagination: { page: query.page, limit: query.limit, total: context.total }, access: { proposeGoal: context.canPropose === true } };
    },
  };
}
module.exports = { MyGoalsError, fail, invalid, parseQuery, projectGoal, projectKR, createMyGoalsService };
