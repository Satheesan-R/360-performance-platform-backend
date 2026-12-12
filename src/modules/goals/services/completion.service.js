'use strict';

const {
  assert
} = require('./check-in.validation');
const {
  evaluateCompletion
} = require('./completion-engine');
const mongoose = require('mongoose');
const rev = n => Number.isSafeInteger(n) && n >= 0;
const idok = s => typeof s === 'string' && !!s && s.length <= 128;
function parse(b, decision = false) {
  const keys = ['expectedVersion', 'expectedApprovalRevision', 'expectedCheckInRevision', 'expectedCompletionRevision', 'confirmed', 'reason', ...(decision ? ['decision'] : [])];
  assert(b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === keys.length && keys.every(k => Object.hasOwn(b, k)), 400, 'INVALID_INPUT', 'Unexpected request fields.');
  assert(b.confirmed === true && typeof b.reason === 'string' && b.reason.trim().length <= 1000 && b.expectedVersion > 0 && [b.expectedVersion, b.expectedApprovalRevision, b.expectedCheckInRevision, b.expectedCompletionRevision].every(rev), 400, 'INVALID_INPUT', 'Confirmation and current revisions required.');
  if (decision) assert(['confirmed', 'rejected'].includes(b.decision) && (b.decision !== 'rejected' || b.reason.trim()), 400, 'INVALID_DECISION', 'Valid decision and rejection reason required.');
  return {
    ...b,
    reason: b.reason.trim()
  };
}
function scope(c, id) {
  assert(c?.visible === true && idok(c.employeeId) && idok(c.organizationId) && c.goal?.id === id && c.goal.organizationId === c.organizationId && c.plan?.id === c.goal.planId && c.plan.organizationId === c.organizationId, 404, 'UNAVAILABLE', 'Goal unavailable.');
  return c.goal;
}
function state(c, g, b) {
  assert(c.plan.status === 'active' && g.status === 'active', 409, 'LOCKED', 'Goal and Plan must remain active.');
  assert(g.version === b.expectedVersion && g.approvalRevision === b.expectedApprovalRevision && g.checkInRevision === b.expectedCheckInRevision && g.completionRevision === b.expectedCompletionRevision && rev(g.completionRevision + 1), 409, 'STALE_VERSION', 'Reload the completion request.');
}
function evaluation(c, g) {
  assert(c.graph?.planId === g.planId && c.graph.organizationId === c.organizationId, 409, 'INCOMPLETE_GRAPH', 'Completion context unavailable.');
  const root = c.graph.goals?.find(x => x.id === g.id);
  assert(root && ['version', 'approvalRevision', 'checkInRevision', 'completionRevision', 'status'].every(k => root[k] === g[k]), 409, 'STALE_GRAPH', 'Completion context changed.');
  return evaluateCompletion(c.graph, g.id);
}
// Workspace adapter must whitelist fields and independently authorize evidence/snapshot rows.
function createCompletionService({
  repository,
  clock = () => new Date().toISOString(),
  newId = () => String(new mongoose.Types.ObjectId())
}) {
  if (['listAuthorized', 'withWriteContext'].some(k => typeof repository?.[k] !== 'function')) throw Error('Trusted completion adapters required');
  return {
    async list(actor, query = {}) {
      assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required.');
      assert(query && !Array.isArray(query) && Object.keys(query).length === 0, 400, 'INVALID_QUERY', 'Completion workspace accepts no query parameters');
      return repository.listAuthorized(actor);
    },
    async request(actor, id, raw) {
      assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required.');
      const b = parse(raw);
      return repository.withWriteContext(actor, id, null, async (c, commit) => {
        const g = scope(c, id);
        assert(c.canRequest === true && g.ownerId === c.employeeId, 403, 'FORBIDDEN', 'Only authorized accountable owner can request.');
        state(c, g, b);
        assert(g.currentCompletionRequestId === null && c.pendingRequestAbsent === true, 409, 'PENDING_REQUEST', 'Resolve the existing completion request.');
        const a = c.approver;
        assert(a?.eligible === true && a.organizationId === c.organizationId && idok(a.id) && a.id !== g.ownerId && a.id !== c.employeeId, 409, 'NO_APPROVER', 'Independent superior unavailable.');
        const e = evaluation(c, g);
        assert(e.eligible, 409, 'TARGETS_UNMET', 'Completion requirements not met.');
        const request = {
          id: newId(),
          goalId: g.id,
          organizationId: c.organizationId,
          ownerId: g.ownerId,
          requestedById: c.employeeId,
          approverId: a.id,
          goalVersion: g.version,
          approvalRevision: g.approvalRevision,
          checkInRevision: g.checkInRevision,
          completionRevision: g.completionRevision + 1,
          reason: b.reason,
          requestedAt: clock(),
          snapshot: e.proof,
          fingerprint: e.fingerprint
        };
        await commit({
          kind: 'request',
          goal: g,
          request
        });
        return {
          requestId: request.id,
          goalStatus: 'active',
          requestStatus: 'pending',
          completionRevision: g.completionRevision + 1
        };
      }, {
        action: 'request',
        input: b
      });
    },
    async decide(actor, id, requestId, raw) {
      assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required.');
      const b = parse(raw, true);
      return repository.withWriteContext(actor, id, requestId, async (c, commit) => {
        const g = scope(c, id);
        state(c, g, b);
        const r = c.request;
        assert(r?.id === requestId && r.goalId === g.id && r.organizationId === c.organizationId && g.currentCompletionRequestId === r.id && c.terminalDecisionAbsent === true, 409, 'STALE_REQUEST', 'Pending request unavailable.');
        assert(c.canDecide === true && c.approver?.eligible === true && c.approver.id === c.employeeId && c.approver.organizationId === c.organizationId && r.approverId === c.employeeId && c.employeeId !== g.ownerId && c.employeeId !== r.ownerId && c.employeeId !== r.requestedById, 403, 'FORBIDDEN', 'Independent assigned superior required.');
        if (b.decision === 'confirmed') {
          assert(c.canConfirm === true, 403, 'FORBIDDEN', 'Complete authorized review required.');
          assert(r.ownerId === g.ownerId && r.goalVersion === g.version && r.approvalRevision === g.approvalRevision && r.checkInRevision === g.checkInRevision && r.completionRevision === g.completionRevision, 409, 'STALE_REQUEST', 'Request evidence changed. Reject and request again.');
          const e = evaluation(c, g); // root completionRevision advanced by request itself: compare original pre-request revision
          const proof = e.proof.map(x => x.id === g.id && x.configuration ? {
            ...x,
            completionRevision: r.completionRevision - 1
          } : x);
          const fingerprint = require('node:crypto').createHash('sha256').update(JSON.stringify(proof)).digest('hex');
          assert(e.eligible && fingerprint === r.fingerprint, 409, 'STALE_PROOF', 'Completion evidence changed or targets no longer met.');
        }
        const decision = {
          requestId: r.id,
          goalId: g.id,
          organizationId: c.organizationId,
          actorId: c.employeeId,
          decision: b.decision,
          reason: b.reason,
          decidedAt: clock(),
          goalVersion: g.version
        };
        await commit({
          kind: 'decision',
          goal: g,
          request: r,
          decision
        });
        return {
          requestId: r.id,
          goalStatus: b.decision === 'confirmed' ? 'completed' : 'active',
          requestStatus: b.decision,
          completionRevision: g.completionRevision + 1
        };
      }, {
        action: 'decision',
        input: b
      });
    }
  };
}
module.exports = {
  createCompletionService,
  parse
};
