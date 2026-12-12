'use strict';

const {
  assert,
  CheckInError
} = require('./check-in.validation');
const records = require('../models/completion-records');
const {
  models,
  createTrustedLoaders
} = require('./completion-context');
const {
  createAuthorizedWrite
} = require('./create-objective.guard');
const {
  authorize
} = require('./completion.policy');
async function prepareFreeze(c, op, session) {
  const updates = await require('./progress-integration').recalculateAfterMutation({
    context: c,
    changedIds: [c.goal.id],
    session
  });
  assert(updates.some(x => x.id === c.goal.id), 409, 'STALE_PROOF', 'Active Goal projection unavailable');
}
function createCompletionRepository({
  Goal = models.Goal,
  CompletionRequest = records.CompletionRequest,
  CompletionDecision = records.CompletionDecision,
  Audit = records.CompletionEvent,
  loadAuthorizedContext,
  loadAuthorizedWorkspace,
  withAuthorizedWrite,
  prepareFreeze: freeze = prepareFreeze,
  clock
} = {}) {
  const loaders = createTrustedLoaders({
    clock
  });
  loadAuthorizedContext ??= loaders.loadAuthorizedContext;
  loadAuthorizedWorkspace ??= loaders.loadAuthorizedWorkspace;
  withAuthorizedWrite ??= createAuthorizedWrite({
    models,
    loadAuthorizedContext,
    authorize
  });
  if (![loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite, freeze].every(x => typeof x === 'function')) throw TypeError('Trusted completion adapters required');
  return {
    listAuthorized: loadAuthorizedWorkspace,
    async withWriteContext(actor, id, requestId, work, options) {
      const query = {
        goalId: id,
        requestId,
        ...options
      };
      try {
        return await withAuthorizedWrite(actor, query, async (c, session) => {
          assert(session?.inTransaction?.() === true, 503, 'WRITE_CONTEXT_UNAVAILABLE', 'Active guarded transaction required');
          authorize(c, query);
          let saved = false;
          return work(c, async op => {
            assert(!saved, 409, 'STALE_REQUEST', 'Transition already persisted');
            saved = true;
            const g = c.goal,
              next = g.completionRevision + 1,
              set = {
                completionRevision: next
              };
            if (op.kind === 'request') {
              assert(op.request.completionRevision === next, 409, 'STALE_VERSION', 'Request revision changed');
              set.currentCompletionRequestId = op.request.id;
              await CompletionRequest.create([{
                _id: op.request.id,
                goalId: g.id,
                planId: g.planId,
                organizationId: c.organizationId,
                ownerEmployeeId: g.ownerId,
                ownerUserId: c.owner.user._id,
                requestedByEmployeeId: c.employeeId,
                requestedByUserId: c.actorUserId,
                approverEmployeeId: c.approver.id,
                approverUserId: c.approver.userId,
                approverSource: 'reporting_relationship',
                goalTitle: g.title,
                planTitle: c.plan.title,
                ownerName: c.ownerName,
                approverName: c.approver.name,
                goalVersion: g.version,
                approvalRevision: g.approvalRevision,
                checkInRevision: g.checkInRevision,
                completionRevision: next,
                reason: op.request.reason,
                requestedAt: new Date(op.request.requestedAt),
                snapshot: op.request.snapshot,
                fingerprint: op.request.fingerprint
              }], {
                session
              });
            } else {
              set.currentCompletionRequestId = null;
              if (op.decision.decision === 'confirmed') {
                await freeze(c, op, session);
                Object.assign(set, {
                  status: 'completed',
                  confirmedCompletionId: op.request.id,
                  completedAt: new Date(op.decision.decidedAt)
                });
              }
              assert(new Date(op.decision.decidedAt) >= op.request.requestedAt, 409, 'CLOCK_UNAVAILABLE', 'Decision precedes request');
              await CompletionDecision.create([{
                requestId: op.request.id,
                goalId: g.id,
                planId: g.planId,
                organizationId: c.organizationId,
                actorEmployeeId: c.employeeId,
                actorUserId: c.actorUserId,
                goalVersion: op.request.goalVersion,
                currentVersion: g.version,
                approvalRevision: g.approvalRevision,
                checkInRevision: g.checkInRevision,
                completionRevision: next,
                decision: op.decision.decision,
                reason: op.decision.reason,
                decidedAt: new Date(op.decision.decidedAt)
              }], {
                session
              });
            }
            const updated = await Goal.updateOne({
              _id: g.id,
              organizationId: c.organizationId,
              planId: g.planId,
              status: 'active',
              version: g.version,
              approvalRevision: g.approvalRevision,
              checkInRevision: g.checkInRevision,
              completionRevision: g.completionRevision,
              currentCompletionRequestId: g.currentCompletionRequestId,
              confirmedCompletionId: null,
              completedAt: null
            }, {
              $set: set
            }, {
              session,
              runValidators: true
            });
            assert(updated.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed');
            await Audit.create([{
              requestId: op.request.id,
              goalId: g.id,
              planId: g.planId,
              organizationId: c.organizationId,
              actorEmployeeId: c.employeeId,
              actorUserId: c.actorUserId,
              goalVersion: op.kind === 'request' ? g.version : op.request.goalVersion,
              currentVersion: g.version,
              approvalRevision: g.approvalRevision,
              checkInRevision: g.checkInRevision,
              completionRevision: next,
              type: op.kind === 'request' ? 'completion_requested' : 'completion_' + op.decision.decision,
              reason: op.kind === 'request' ? op.request.reason : op.decision.reason,
              createdAt: new Date(op.kind === 'request' ? op.request.requestedAt : op.decision.decidedAt)
            }], {
              session
            });
          });
        });
      } catch (e) {
        if (e.hasErrorLabel?.('UnknownTransactionCommitResult')) throw new CheckInError(503, 'UNCERTAIN_WRITE', 'Inspect authorized completion history before submitting again');
        if (e.code === 11000) throw new CheckInError(409, 'STALE_REQUEST', 'Completion transition already exists; reload');
        throw e;
      }
    }
  };
}
module.exports = {
  createCompletionRepository,
  prepareFreeze
};
