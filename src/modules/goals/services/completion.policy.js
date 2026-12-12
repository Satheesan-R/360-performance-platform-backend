'use strict';

const {
  assert,
  same,
  integer
} = require('./check-in.validation');
const {
  evaluate,
  matchesCurrentProof
} = require('./completion-context');
function authorize(c, q) {
  assert(c?.visible && c.goal, 404, 'UNAVAILABLE', 'Goal unavailable');
  assert(c.storageReady === true, 503, 'COMPLETION_STORAGE_UNAVAILABLE', 'Completion storage requires initialization');
  assert(c.metadataReady === true, 409, 'MIGRATION_REQUIRED', 'Completion metadata requires explicit migration or review');
  const g = c.goal,
    b = q.input;
  assert(c.plan.status === 'active' && g.status === 'active', 409, 'LOCKED', 'Goal and Plan must remain active');
  assert(b && g.version === b.expectedVersion && g.approvalRevision === b.expectedApprovalRevision && g.checkInRevision === b.expectedCheckInRevision && g.completionRevision === b.expectedCompletionRevision && integer(g.completionRevision + 1), 409, 'STALE_VERSION', 'Reload completion workflow');
  if (q.action === 'request') {
    assert(c.canRequest === true && same(c.employeeId, g.ownerId), 403, 'FORBIDDEN', 'Only the accountable owner may request');
    assert(c.pendingRequestAbsent === true && g.currentCompletionRequestId === null, 409, 'PENDING_REQUEST', 'Resolve the existing completion request');
    assert(c.approver?.eligible === true && !same(c.approver.id, c.employeeId), 409, 'NO_APPROVER', 'An eligible independent superior is required');
    assert(c.graph, 409, 'INCOMPLETE_GRAPH', 'Complete verified context required');
    assert(evaluate(c).eligible, 409, 'TARGETS_UNMET', 'Verified completion requirements are not met');
  } else {
    assert(q.action === 'decision', 400, 'INVALID_INPUT', 'Invalid completion action');
    assert(c.request && c.terminalDecisionAbsent && g.currentCompletionRequestId === c.request.id && c.requestTrusted, 409, 'STALE_REQUEST', 'Trusted pending request unavailable');
    assert(c.canDecide === true, 403, 'FORBIDDEN', 'The currently eligible assigned independent superior is required');
    if (b.decision === 'confirmed') {
      assert(matchesCurrentProof(c), 409, 'STALE_PROOF', 'Completion proof changed; reject and request again');
      assert(c.canConfirm === true, 403, 'FORBIDDEN', 'Complete authorized evidence review is required');
    }
  }
  return {
    dependencies: c.dependencies
  };
}
module.exports = {
  authorize
};
