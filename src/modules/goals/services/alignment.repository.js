'use strict';
const mongoose = require('mongoose');
const Goal = require('../models/goal');
const GoalPlan = require('../models/goalplan');
const readAccess = require('./readaccess');
const { AlignmentError, LIMIT } = require('./alignment.service');

const unavailable = () => new AlignmentError(503, 'READ_CONTEXT_UNAVAILABLE', 'Consistent Goal read context unavailable');
// No write guards or counters: identity, policies, Plans and Goals share one read-only snapshot.
async function withReadContext(read, connection = mongoose.connection) {
  let session;
  try {
    try { session = await connection.startSession(); } catch { throw unavailable(); }
    return await session.withTransaction(() => read(session), {
      readConcern: { level: 'snapshot' }, readPreference: 'primary', writeConcern: { w: 'majority' },
    });
  } catch (error) {
    if (error instanceof AlignmentError || error.statusCode) throw error;
    // A standalone deployment cannot supply the promised read context.
    if ([20, 303, 263, 134, 133].includes(error.code) || /replica set|snapshot|transaction.*not supported/i.test(error.message || '')) throw unavailable();
    throw error;
  } finally { if (session) await session.endSession(); }
}
function createTrustedAdapters() {
  return {
    Goal, withReadContext,
    async loadAuthorizedPlans(auth, session) {
      const actor = await readAccess.resolveActor({ user: auth }, session);
      const scope = readAccess.planReadFilter(actor);
      if (!scope) throw new AlignmentError(403, 'FORBIDDEN', 'Goal read scope unavailable');
      const plans = await GoalPlan.find(scope).select('_id name status organizationId')
        .sort({ name: 1, _id: 1 }).collation({ locale: 'simple' }).session(session).lean();
      return { allowed: true, actor, organizationId: String(actor.organizationId),
        plans: plans.map(plan => ({ id: String(plan._id), title: plan.name, status: plan.status, organizationId: String(plan.organizationId) })) };
    },
    async authorizedGoalFilter(context) {
      const scope = readAccess.planReadFilter(context.actor);
      if (!scope || String(scope.organizationId) !== context.organizationId) throw new AlignmentError(403, 'FORBIDDEN', 'Goal read scope unavailable');
      return { ...scope, ...readAccess.goalVisibility(context.actor) };
    },
    mapAuthorizedGoal(raw) {
      if (![raw._id, raw.organizationId, raw.planId].every(value => mongoose.isObjectIdOrHexString(value))
        || (raw.parentGoalId != null && !mongoose.isObjectIdOrHexString(raw.parentGoalId))
        || !raw.owner || [raw.owner.firstName, raw.owner.lastName].some(value => value != null && typeof value !== 'string')) {
        throw new AlignmentError(500, 'INVALID_HIERARCHY', 'Goal hierarchy is inconsistent');
      }
      return {
        id: String(raw._id), title: raw.title, description: raw.description, organizationId: String(raw.organizationId),
        planId: String(raw.planId), scope: raw.level, ownerName: [raw.owner.firstName, raw.owner.lastName].filter(Boolean).join(' ').trim() || null,
        status: raw.status, approval: raw.approvalValue ?? null, reportedProgress: raw.aggregationConfig && raw.status !== 'draft' || raw.aggregationMode && raw.aggregationMode !== 'own_key_results' ? raw.verifiedMeasurement?.reportedProgress ?? null : raw.reportedProgress,
        verifiedProgress: raw.verifiedMeasurement?.verifiedProgress ?? null,
        ...(raw.verifiedMeasurement ? { verificationStatus: raw.verifiedMeasurement.verificationStatus, ...(typeof raw.verifiedMeasurement.verificationIncomplete === 'boolean' ? {verificationIncomplete:raw.verifiedMeasurement.verificationIncomplete} : {}) } : {}), aggregationMode: raw.aggregationMode, canViewDetails: true,
        parentId: raw.parentGoalId == null ? null : String(raw.parentGoalId), standaloneReason: raw.standaloneReason,
      };
    },
  };
}
function createAlignmentRepository(adapters = createTrustedAdapters()) {
  const { Goal: GoalModel, loadAuthorizedPlans, authorizedGoalFilter, mapAuthorizedGoal, withReadContext: readContext } = adapters;
  if (typeof GoalModel?.aggregate !== 'function'
    || [loadAuthorizedPlans, authorizedGoalFilter, mapAuthorizedGoal, readContext].some(fn => typeof fn !== 'function')) {
    throw new TypeError('Trusted alignment models and all authorization/read-context adapters required');
  }
  return {
    loadAuthorizedAlignment(auth, requested) {
      return readContext(async session => {
        if (!session) throw unavailable();
        const context = await loadAuthorizedPlans(auth, session);
        if (!context || context.allowed !== true || !mongoose.isObjectIdOrHexString(context.organizationId) || !Array.isArray(context.plans)) {
          throw new AlignmentError(403, 'FORBIDDEN', 'Goal read scope unavailable');
        }
        const plan = requested ? context.plans.find(item => item.id === requested) : context.plans[0];
        if (requested && !plan) throw new AlignmentError(404, 'PLAN_UNAVAILABLE', 'Goal Plan unavailable');
        if (!plan) return { ...context, planId: null, complete: true, goals: [] };
        if (!mongoose.isObjectIdOrHexString(plan.id) || plan.organizationId !== context.organizationId) {
          throw new AlignmentError(500, 'INVALID_HIERARCHY', 'Goal hierarchy is inconsistent');
        }
        const filter = await authorizedGoalFilter(context, plan, session);
        if (!filter || typeof filter !== 'object' || Array.isArray(filter) || !Object.keys(filter).length) {
          throw new AlignmentError(403, 'FORBIDDEN', 'Goal read scope unavailable');
        }
        const scope = { organizationId: new mongoose.Types.ObjectId(context.organizationId), planId: new mongoose.Types.ObjectId(plan.id) };
        // Reuse the same Goal and safe owner authorization stages as UI 01-04 reads.
        const stages = readAccess.authorizedGoalStages(context.actor, scope.planId);
        stages[0] = { $match: { $and: [scope, filter, stages[0].$match] } };
        const records = await GoalModel.aggregate([
          ...stages, { $limit: LIMIT + 1 },
          { $project: { title: 1, description: 1, organizationId: 1, planId: 1, level: 1, status: 1, parentGoalId: 1,
            standaloneReason: 1, reportedProgress: 1, owner: 1, ownerEmployeeId: 1, version: 1, checkInRevision: 1, aggregationConfig: 1, aggregationMode: 1, verificationIncomplete: 1, verifiedProgress: 1, verificationStatus: 1, approvalValue: readAccess.initialApprovalExpression() } },
        ]).session(session).exec();
        if (records.length > LIMIT) throw new AlignmentError(409, 'HIERARCHY_LIMIT', 'Goal Plan exceeds the supported hierarchy size');
        const verified = await require('./measurement-context').loadSummaries(records, session);
        for (const raw of records) raw.verifiedMeasurement = verified.get(String(raw._id));
        const goals = [];
        for (const raw of records) goals.push(await mapAuthorizedGoal(raw, context, session));
        return { ...context, planId: plan.id, complete: true, goals };
      });
    },
  };
}
module.exports = { createAlignmentRepository, createTrustedAdapters, withReadContext };
