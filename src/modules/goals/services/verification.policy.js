'use strict';
const { assert, same, integer } = require('./check-in.validation');
const { supportedGoal } = require('./key-result.validation');
const { approvedActivation } = require('./check-in.policy');
const { validateHistory, evidenceValid } = require('./measurement-history');
function authorize(c, query, mutation = true) {
  const g = c?.goal, k = c?.keyResults?.find(k => k.id === query.krId), r = k?.history.find(r => r.id === query.checkInId);
  assert(c?.visible && g && same(g.organizationId, c.organizationId) && r, 404, 'UNAVAILABLE', 'Submission unavailable');
  assert(c.assignedVerifier?.eligible === true && same(c.assignedVerifier.id, c.employeeId)
    && same(c.assignedVerifier.userId, c.actor.user._id) && c.canViewDetails === true
    && !same(c.employeeId, g.ownerId) && !same(c.employeeId, r.ownerId) && !same(c.employeeId, r.actorId)
    && !same(c.actor.user._id, r.actorUserId), 403, 'FORBIDDEN', 'Only the currently eligible assigned independent verifier may decide');
  assert(typeof c.employeeName === 'string' && c.employeeName.trim() && c.employeeName.length <= 200,
    409, 'IDENTITY_UNAVAILABLE', 'An independent verifier display name is required');
  assert(c.now instanceof Date && Number.isFinite(c.now.getTime()) && c.now >= new Date(r.submittedAt),
    409, 'INVALID_HISTORY', 'Submission timestamp is inconsistent with server time');
  assert(c.verificationSupported === true && c.storageReady === true, 503, 'VERIFICATION_STORAGE_UNAVAILABLE', 'Verification history storage requires initialization');
  assert(supportedGoal(c.rawGoal) && g.status === 'active' && g.approval === 'approved'
    && g.approvedVersion === g.version && g.currentSubmissionId === null && c.pendingCount === 0
    && c.plan.status === 'active' && approvedActivation(c), 409, 'LOCKED', 'An active Goal and Plan with exact independent approval are required');
  assert(c.historyComplete === true, 409, 'HISTORY_UNAVAILABLE', 'Complete trustworthy history is required');
  assert(g.aggregationMode !== 'children_only' && (c.aggregationIntegrated === true || c.aggregationIntegrated === undefined && g.aggregationMode === 'own_key_results' && c.noConfiguredAncestorContribution === true),
    409, 'AGGREGATION_DEPENDENCY', 'Complete trusted aggregation context is required');
  validateHistory(c);
  assert(r.status === 'pending', 409, 'STALE_SUBMISSION', 'Submission already has a terminal decision');
  assert(integer(g.checkInRevision) && g.checkInRevision < Number.MAX_SAFE_INTEGER, 409, 'REVISION_LIMIT', 'Check-in revision limit reached');
  if (mutation) {
    const i = query.input;
    assert(g.version === i.expectedVersion && g.approvalRevision === i.expectedApprovalRevision
      && g.checkInRevision === i.expectedCheckInRevision, 409, 'STALE_VERSION', 'Goal or measurement workflow changed; reload');
    assert(r.sequence === i.expectedSequence, 409, 'STALE_SUBMISSION', 'Review the exact pending sequence');
    if (i.decision === 'accepted') assert(evidenceValid(k, r), 409, 'INVALID_EVIDENCE', 'Required safe evidence is unavailable');
  }
  return { dependencies: c.dependencies };
}
function capabilities(c, k, r) {
  try {
    authorize(c, { krId: k.id, checkInId: r.id }, false);
    return { canVerify: true, canAccept: evidenceValid(k, r), canReject: true,
      blocker: evidenceValid(k, r) ? null : 'INVALID_EVIDENCE' };
  } catch (error) {
    if (!error.statusCode) throw error;
    return { canVerify: false, canAccept: false, canReject: false, blocker: error.code };
  }
}
module.exports = { authorize, capabilities };
