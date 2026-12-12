'use strict';
const { assert, same, integer, validId, validDefinition, progress, safeEvidenceLink, inWindow } = require('./check-in.validation');
const { recordMatches } = require('./approval.policy');
const { supportedGoal } = require('./key-result.validation');
const LIMITS = Object.freeze({ goals: 2000, keys: 10000, history: 10000, bytes: 8 * 1024 * 1024 });
const iso = value => value instanceof Date && Number.isFinite(value.getTime());
function approvedActivation(context) {
  const { goal: g, submission: s, decision: d, activation: a } = context;
  if (!s || !d || !a || !recordMatches(s, context)) return false;
  const linked = row => same(row.organizationId, context.organizationId) && same(row.goalId, g.id) && row.version === g.version;
  return linked(s) && linked(d) && linked(a) && same(s._id, g.approvedSubmissionId)
    && same(d.submissionId, s._id) && same(a.submissionId, s._id) && d.status === 'approved'
    && s.approvalRevision + 1 === d.approvalRevision && d.approvalRevision + 1 === a.approvalRevision
    && a.approvalRevision === g.approvalRevision && same(s.submittedByEmployeeId, g.ownerId)
    && same(s.ownerEmployeeId, g.ownerId) && same(d.actorEmployeeId, s.approverEmployeeId)
    && validId(s.approverEmployeeId) && validId(d.actorEmployeeId) && validId(d.actorUserId) && validId(s.submittedByUserId) && validId(a.actorEmployeeId) && validId(a.actorUserId)
    && !same(d.actorEmployeeId, g.ownerId) && !same(d.actorUserId, s.submittedByUserId)
    && iso(s.submittedAt) && iso(d.decidedAt) && iso(a.activatedAt)
    && s.submittedAt <= d.decidedAt && d.decidedAt <= a.activatedAt;
}
const { validateHistory, effective } = require('./measurement-history');
function authorize(c, query, mutation = true) {
  const g = c?.goal;
  assert(c?.visible === true && g && same(g.organizationId, c.organizationId), 404, 'UNAVAILABLE', 'Goal unavailable');
  assert(c.canCheckIn === true && same(c.employeeId, g.ownerId), 403, 'FORBIDDEN', 'Only the accountable owner is authorized to check in');
  assert(typeof c.employeeName === 'string' && c.employeeName.trim() && c.employeeName.length <= 200,
    409, 'IDENTITY_UNAVAILABLE', 'An accountable Employee display name is required');
  assert(c.storageReady === true, 503, 'CHECK_IN_STORAGE_UNAVAILABLE', 'Check-in storage prerequisites are unavailable');
  assert(supportedGoal(c.rawGoal) && integer(g.checkInRevision) && integer(g.approvalRevision) && g.version > 0
    && g.version === g.approvedVersion && g.approval === 'approved' && g.status === 'active'
    && g.currentSubmissionId === null && c.pendingCount === 0 && approvedActivation(c),
  409, 'NOT_APPROVED', 'An active Goal and independently approved exact current version are required');
  assert(c.businessDate !== null, 409, 'BUSINESS_DATE_UNAVAILABLE', 'A valid organization business timezone is required');
  assert(inWindow(c.plan, c.businessDate), 409, 'OUTSIDE_WINDOW', 'An active Plan and an eligible business date are required');
  assert(c.historyComplete === true, 409, 'HISTORY_UNAVAILABLE', 'Complete history is required');
  assert(g.aggregationMode !== 'children_only' && (c.aggregationIntegrated === true || c.aggregationIntegrated === undefined && g.aggregationMode === 'own_key_results' && c.noConfiguredAncestorContribution === true),
    409, 'AGGREGATION_DEPENDENCY', 'Complete trusted aggregation context is required');
  validateHistory(c);
  if (query.krId) assert(c.keyResults.some(k => k.id === query.krId), 404, 'UNAVAILABLE', 'Key Result unavailable');
  if (mutation) {
    assert(c.historyCount < LIMITS.history, 409, 'SIZE_LIMIT', 'Check-in history limit reached; authorized pagination is required before further appends');
    const i = query.input;
    assert(g.version === i.expectedVersion && g.approvalRevision === i.expectedApprovalRevision
      && g.checkInRevision === i.expectedCheckInRevision, 409, 'STALE_VERSION', 'Goal or check-in history changed; reload before submitting');
    assert(g.checkInRevision < Number.MAX_SAFE_INTEGER, 409, 'REVISION_LIMIT', 'Check-in revision limit reached');
  }
  return { dependencies: c.dependencies };
}
function capability(c) {
  try { authorize(c, {}, false); return { canCheckIn: true, blocker: null }; }
  catch (error) { if (!error.statusCode) throw error; return { canCheckIn: false, blocker: error.code }; }
}
module.exports = { LIMITS, approvedActivation, validateHistory, effective, authorize, capability };
