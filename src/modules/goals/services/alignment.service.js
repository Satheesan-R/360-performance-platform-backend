'use strict';
const mongoose = require('mongoose');
const LIMIT = 2000;
const rank = Object.freeze({ organization: 0, department: 1, team: 2, individual: 3 });
const statuses = ['draft', 'active', 'completed', 'cancelled'];
const approvals = ['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected'];
const aggregations = ['own_key_results', 'children_only', 'blended'];
const validId = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const progress = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
class AlignmentError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.statusCode = status; this.code = code; }
}
function fail(status, code, message) { throw new AlignmentError(status, code, message); }
function invalid() { fail(500, 'INVALID_HIERARCHY', 'Goal hierarchy is inconsistent'); }
function parseQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => key !== 'planId')
    || (Object.hasOwn(query, 'planId') && (typeof query.planId !== 'string' || !mongoose.isObjectIdOrHexString(query.planId)))) {
    fail(400, 'INVALID_QUERY', 'Only an optional valid planId is accepted');
  }
  return query.planId?.toLowerCase() || null;
}
// Only the authorized dataset participates in classification. Never fetch an ancestor.
function projectForest(records, plan, organizationId) {
  if (!Array.isArray(records)) invalid();
  if (records.length > LIMIT) fail(409, 'HIERARCHY_LIMIT', 'Goal Plan exceeds the supported hierarchy size');
  const byId = new Map();
  for (const goal of records) {
    if (!goal || !validId(goal.id) || byId.has(goal.id) || goal.organizationId !== organizationId || goal.planId !== plan.id
      || !Object.hasOwn(rank, goal.scope) || !statuses.includes(goal.status) || typeof goal.title !== 'string' || !goal.title.trim()
      || (goal.description != null && typeof goal.description !== 'string')
      || (goal.parentId != null && !validId(goal.parentId))) invalid();
    byId.set(goal.id, goal);
  }
  const roots = [], children = new Map();
  for (const goal of records) {
    const parent = goal.parentId == null ? null : byId.get(goal.parentId);
    let alignment;
    if (goal.scope === 'organization') alignment = goal.parentId == null ? 'root' : 'invalid';
    else if (goal.parentId == null) alignment = typeof goal.standaloneReason === 'string' && goal.standaloneReason.trim() ? 'standalone' : 'invalid';
    else if (goal.parentId === goal.id) alignment = 'invalid';
    else if (!parent) alignment = 'unavailable';
    else alignment = rank[parent.scope] < rank[goal.scope] ? 'aligned' : 'invalid';
    const row = {
      id: goal.id, title: goal.title, description: goal.description ?? '', planId: plan.id, planTitle: plan.title,
      scope: goal.scope, ownerName: typeof goal.ownerName === 'string' ? goal.ownerName : null, status: goal.status,
      approval: approvals.includes(goal.approval) ? goal.approval : null,
      reportedProgress: progress(goal.reportedProgress),
      // Stage 06 does not yet support verified measurement. Never infer it from legacy data.
      verifiedProgress: goal.verificationStatus ? progress(goal.verifiedProgress) : null,
      ...(goal.verificationStatus ? { verificationStatus: goal.verificationStatus, ...(typeof goal.verificationIncomplete === 'boolean' ? {verificationIncomplete:goal.verificationIncomplete} : {}) } : {}), aggregationMode: aggregations.includes(goal.aggregationMode) ? goal.aggregationMode : null,
      canViewDetails: goal.canViewDetails === true, parentId: alignment === 'aligned' ? goal.parentId : null, alignment,
    };
    if (row.parentId === null) roots.push(row);
    else { if (!children.has(row.parentId)) children.set(row.parentId, []); children.get(row.parentId).push(row); }
  }
  const compare = (a, b) => a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const result = [], visited = new Set();
  function visit(row, depth) {
    if (depth > 4 || visited.has(row.id)) invalid();
    visited.add(row.id); result.push(row);
    for (const child of (children.get(row.id) || []).sort(compare)) visit(child, depth + 1);
  }
  for (const root of roots.sort(compare)) visit(root, 1);
  if (result.length !== records.length) invalid();
  return result;
}
function createAlignmentService(repository) {
  if (typeof repository?.loadAuthorizedAlignment !== 'function') throw new TypeError('Trusted alignment repository required');
  return {
    async get(actor, rawQuery) {
      if (!actor || (!actor.id && !actor.userId) || actor.purpose) fail(401, 'UNAUTHENTICATED', 'Authentication required');
      const requested = parseQuery(rawQuery);
      const context = await repository.loadAuthorizedAlignment(actor, requested);
      if (!context || context.allowed !== true) fail(403, 'FORBIDDEN', 'Goal read scope unavailable');
      if (!validId(context.organizationId) || !Array.isArray(context.plans)) invalid();
      const ids = new Set();
      for (const plan of context.plans) {
        if (!plan || !validId(plan.id) || ids.has(plan.id) || plan.organizationId !== context.organizationId
          || typeof plan.title !== 'string' || !plan.title.trim() || !['draft', 'active', 'closed', 'archived'].includes(plan.status)) invalid();
        ids.add(plan.id);
      }
      const plan = requested ? context.plans.find(item => item.id === requested) : context.plans[0];
      if (requested && !plan) fail(404, 'PLAN_UNAVAILABLE', 'Goal Plan unavailable');
      if (context.complete !== true || context.planId !== (plan?.id ?? null)
        || !Array.isArray(context.goals) || (!plan && context.goals.length)) {
        fail(409, 'INCOMPLETE_HIERARCHY', 'Complete authorized hierarchy unavailable');
      }
      return {
        planId: plan?.id ?? null,
        plans: context.plans.map(item => ({ id: item.id, title: item.title, status: item.status })),
        goals: plan ? projectForest(context.goals, plan, context.organizationId) : [],
      };
    },
  };
}
module.exports = { AlignmentError, LIMIT, parseQuery, projectForest, createAlignmentService };
