'use strict';
const mongoose = require('mongoose');
const entities = {
  Goal: require('../models/goal'), GoalPlan: require('../models/goalplan'), KeyResult: require('../models/keyresult'),
  GoalCheckIn: require('../models/goalcheckin'), Organization: require('../../organization/models/organization'),
  User: require('../../auth/models/usermodel'), Employee: require('../../auth/models/employee'),
  Department: require('../../organization/models/department'), Team: require('../../organization/models/team'),
};
const verification = require('../models/verification-decision');
const { assert, same, CheckInError } = require('./check-in.validation');
const { authorize } = require('./verification.policy');
const { resolveVerifier, authorizeMeasurementRead } = require('./measurement-context');
const { createTrustedLoaders: checkInLoaders } = require('./check-in.repository');
const { createAuthorizedWrite } = require('./create-objective.guard');
const { withReadContext } = require('./alignment.repository');
const readAccess = require('./readaccess');
const oid = id => new mongoose.Types.ObjectId(String(id));
function createTrustedLoaders({ clock } = {}) {
  const loaders = checkInLoaders({ clock, authorizeRead: authorizeMeasurementRead });
  async function loadAuthorizedContext(auth, query, session, base = null, raw = null, budget) {
    const c = await loaders.loadAuthorizedContext(auth, query, session, base, raw, budget);
    c.assignedVerifier = await resolveVerifier(c.rawGoal, c.organizationId, session);
    const deps = new Map(c.dependencies.map(d => [d.model + ':' + d.id, d]));
    for (const d of c.assignedVerifier.dependencies) deps.set(d.model + ':' + d.id, d);
    c.dependencies = [...deps.values()];
    return c;
  }
  async function loadAuthorizedWorkspace(auth) {
    return withReadContext(async session => {
      const base = await loaders.baseContext(auth, session), self = oid(base.employeeId);
      const stages = readAccess.authorizedGoalStages(base.actor, { $in: base.rawPlans.map(p => p._id) });
      const rows = await entities.GoalCheckIn.aggregate([
        { $match: { organizationId: oid(base.organizationId) } },
        { $lookup: { from: entities.Goal.collection.name, let: { id: '$goalId' }, pipeline: [
          ...stages, { $match: { $expr: { $eq: ['$_id', '$$id'] } } },
          { $project: { _id: 1, approvedSubmissionId: 1, ownerEmployeeId: 1 } },
        ], as: 'goal' } }, { $unwind: '$goal' },
        { $lookup: { from: verification.VerificationDecision.collection.name, localField: '_id', foreignField: 'checkInId',
          pipeline: [{ $match: { organizationId: oid(base.organizationId), verifierEmployeeId: self } }, { $project: { _id: 1 } }], as: 'pastDecision' } },
        { $lookup: { from: require('../models/approval-records').Submission.collection.name, localField: 'goal.approvedSubmissionId', foreignField: '_id',
          pipeline: [{ $match: { organizationId: oid(base.organizationId), approverEmployeeId: self } }, { $project: { _id: 1 } }], as: 'assignment' } },
        { $lookup: { from: entities.Employee.collection.name, localField: 'goal.ownerEmployeeId', foreignField: '_id',
          pipeline: [{ $match: { organizationId: oid(base.organizationId), managerId: self } }, { $project: { _id: 1 } }], as: 'report' } },
        { $match: { $or: [
          { ownerEmployeeId: self }, { actorEmployeeId: self },
          { status: { $in: ['accepted', 'rejected'] }, 'pastDecision.0': { $exists: true } },
          { status: 'pending', 'assignment.0': { $exists: true }, 'report.0': { $exists: true } },
        ] } }, { $sort: { _id: 1 } }, { $limit: 2001 },
        { $project: { _id: 1, goalId: 1, keyResultId: 1 } },
      ]).session(session);
      assert(rows.length <= 2000, 409, 'SIZE_LIMIT', 'Complete verification workspace exceeds the request limit');
      let unavailableCount = 0;
      const contexts = new Map(), requests = [], budget = { keys: 0, history: 0, bytes: 0 };
      for (const row of rows) {
        const goalId = String(row.goalId);
        try {
          let c = contexts.get(goalId);
          if (!c) {
            c = await loadAuthorizedContext(auth, { goalId, krId: String(row.keyResultId), checkInId: String(row._id) }, session, base, null, budget);
            contexts.set(goalId, c);
          }
          const k = c.keyResults.find(k => k.id === String(row.keyResultId)), r = k?.history.find(r => r.id === String(row._id));
          if (!r || !c.historyComplete) { unavailableCount++; continue; }
          const own = same(c.employeeId, r.ownerId) || same(c.employeeId, r.actorId);
          const d = c.verificationDecisions.find(d => same(d.checkInId, r.id));
          const currentReviewer = c.assignedVerifier.eligible && same(c.assignedVerifier.id, c.employeeId)
            && !same(c.employeeId, r.actorId) && !same(c.actor.user._id, r.actorUserId);
          if (!(own || r.status === 'pending' && currentReviewer || r.status !== 'pending' && d && same(d.verifierEmployeeId, c.employeeId))) continue;
          requests.push({ context: c, key: k, record: r, decision: d });
        } catch (error) { if (![403, 404].includes(error.statusCode)) throw error; }
      }
      return { self: { id: base.employeeId, name: base.employeeName }, complete: true, requests, unavailableCount };
    });
  }
  return { loadAuthorizedContext, loadAuthorizedWorkspace };
}
function createVerificationRepository({ models = entities, VerificationDecision = verification.VerificationDecision,
  loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite, clock } = {}) {
  const loaders = createTrustedLoaders({ clock });
  loadAuthorizedContext ??= loaders.loadAuthorizedContext; loadAuthorizedWorkspace ??= loaders.loadAuthorizedWorkspace;
  withAuthorizedWrite ??= createAuthorizedWrite({ models, loadAuthorizedContext, authorize });
  if (![loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite].every(fn => typeof fn === 'function')) throw new TypeError('Trusted verification adapters required');
  return { listAuthorized: loadAuthorizedWorkspace,
    async withWriteContext(actor, query, work) {
      try {
        return await withAuthorizedWrite(actor, query, async (c, session) => {
          assert(session?.inTransaction?.() === true, 503, 'WRITE_CONTEXT_UNAVAILABLE', 'A real active transaction is required');
          authorize(c, query); let saved = false;
          return work(c, async change => {
            assert(!saved, 409, 'STALE_VERSION', 'Decision already saved'); saved = true;
            const g = c.goal, r = change.record;
            const goal = await models.Goal.updateOne({ _id: g.id, organizationId: c.organizationId, status: 'active', approval: 'approved',
              version: g.version, approvalRevision: g.approvalRevision, checkInRevision: g.checkInRevision, currentSubmissionId: null,
              approvedVersion: g.version, approvedSubmissionId: g.approvedSubmissionId, aggregationMode: g.aggregationMode },
            { $inc: { checkInRevision: 1 }, $set: { reportedProgress: change.projections.reportedProgress,
              verifiedProgress: change.projections.verifiedProgress, verificationStatus: change.projections.verificationStatus } }, { session, runValidators: true });
            assert(goal.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed; reload');
            const status = await models.GoalCheckIn.transitionPending({ _id: r.id, goalId: g.id, keyResultId: r.krId, planId: g.planId,
              organizationId: c.organizationId, sequence: r.sequence, goalVersion: g.version, status: 'pending' }, change.audit.decision, session);
            assert(status.modifiedCount === 1, 409, 'STALE_SUBMISSION', 'Submission already changed');
            for (const k of change.projections.keys) {
              const updated = await models.KeyResult.updateOne({ _id: k.id, organizationId: c.organizationId, planId: g.planId, goalId: g.id },
                { $set: { currentValue: k.actual, verifiedActual: k.verifiedActual, verifiedProgress: k.verifiedProgress, verificationStatus: k.verificationStatus } },
                { session, runValidators: true });
              assert(updated.matchedCount === 1, 409, 'STALE_KR', 'Key Result changed');
            }
            await VerificationDecision.create([change.audit], { session });
            const updates = await require('./progress-integration').recalculateAfterMutation({ context:c,changedIds:[g.id],session });
            return updates.find(u => u.id === g.id)?.progress;
          });
        });
      } catch (error) {
        if (error.hasErrorLabel?.('UnknownTransactionCommitResult')) throw new CheckInError(503, 'UNCERTAIN_WRITE', 'Outcome is uncertain; inspect authorized history before deciding again');
        if (error.code === 11000) throw new CheckInError(409, 'STALE_SUBMISSION', 'A terminal decision already exists; reload');
        throw error;
      }
    },
  };
}
module.exports = { createVerificationRepository, createTrustedLoaders };
