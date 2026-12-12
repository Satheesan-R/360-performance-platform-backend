'use strict';
const crypto = require('crypto');
const { assert, same, workflowReady, readiness } = require('./approval.validation');
function material(goal, keys, snapshotVersion) {
  return { goalId: String(goal.id), ownerId: String(goal.ownerId), planId: String(goal.planId),
    parentId: goal.parentId == null ? null : String(goal.parentId), title: goal.title, description: goal.description || '',
    scope: goal.scope, aggregationMode: goal.aggregationMode,
    ...(snapshotVersion === 2 ? { snapshotVersion: 2, aggregationConfig: canonicalConfig(goal) } : {}),
    keyResults: keys.map(key => ({ id: String(key.id), title: key.title, type: key.type, baseline: key.baseline,
      target: key.target, unit: key.unit, evidenceRequired: key.evidenceRequired })).sort((a, b) => a.id.localeCompare(b.id)) };
}
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function canonicalConfig(goal) { const c = require('./progress-integration').configuration({ aggregationMode: goal.aggregationMode, aggregationConfig: goal.aggregationConfig || goal.configuration });
  return { ...c, children: [...c.children].sort((a,b) => a.goalId.localeCompare(b.goalId)) }; }
const contentHash = (context, snapshotVersion = context.goal.aggregationConfig || context.goal.configuration ? 2 : undefined) => hash(material(context.goal, context.keyResults, snapshotVersion));
function frozenHash(submission) {
  return hash(material({ ...submission.snapshot, id: submission.goalId, ownerId: submission.ownerEmployeeId,
    planId: submission.planId }, submission.snapshot.keyResults, submission.snapshot.snapshotVersion));
}
function recordMatches(submission, context) {
  return !!submission && !!submission.snapshot && Array.isArray(submission.snapshot.keyResults) && same(submission.goalId, context.goal.id) && same(submission.organizationId, context.organizationId)
    && same(submission.planId, context.goal.planId) && same(submission.ownerEmployeeId, context.goal.ownerId)
    && submission.version === context.goal.version && (!submission.snapshot.snapshotVersion ? context.goal.aggregationMode === 'own_key_results' && canonicalConfig(context.goal).mode === 'own_key_results' : submission.snapshot.snapshotVersion === 2)
    && submission.contentHash === contentHash(context, submission.snapshot.snapshotVersion || 1)
    && submission.contentHash === frozenHash(submission);
}
function pending(context, submissionId) {
  const g = context.goal, s = context.pendingSubmission;
  return g.approval === 'pending' && s && same(s._id, submissionId) && same(s._id, g.currentSubmissionId)
    && same(s.goalId, g.id) && same(s.organizationId, context.organizationId) && same(s.planId, g.planId)
    && same(s.ownerEmployeeId, g.ownerId) && same(s.submittedByEmployeeId, g.ownerId)
    && !same(s.approverEmployeeId, s.ownerEmployeeId) && !same(s.approverEmployeeId, s.submittedByEmployeeId)
    && s.version === g.version && s.approvalRevision === g.approvalRevision && context.pendingHasTerminalEvent === false;
}
function authorizeAction(context, query) {
  const { action, input, submissionId } = query, g = context.goal;
  assert(['submit', 'decide', 'withdraw', 'activate'].includes(action), 400, 'INVALID_INPUT', 'Invalid approval action');
  assert(context.visible === true && g && same(g.organizationId, context.organizationId), 404, 'UNAVAILABLE', 'Goal unavailable');
  assert(context.storageReady === true, 503, 'APPROVAL_STORAGE_UNAVAILABLE', 'Approval history storage requires initialization');
  assert(workflowReady(g) && context.supported === true, 409, 'LOCKED', 'Approval metadata requires migration or review');
  assert(g.version === input.expectedVersion && g.approvalRevision === input.expectedApprovalRevision,
    409, 'STALE_VERSION', 'Goal content or workflow changed; reload');
  assert(g.approvalRevision < Number.MAX_SAFE_INTEGER && g.status === 'draft' && ['draft', 'active'].includes(context.plan.status),
    409, 'LOCKED', 'Goal or Plan is locked');
  if (action === 'submit') {
    assert(same(context.employeeId, g.ownerId), 403, 'FORBIDDEN', 'Only the accountable owner may submit');
    assert(['not_submitted', 'changes_requested', 'rejected'].includes(g.approval) && !g.currentSubmissionId && !context.pendingSubmission,
      409, 'LOCKED', 'Goal already has a submission or approved definition');
    readiness(context);
    assert(context.approver && context.approver.eligible === true && !same(context.approver.id, g.ownerId)
      && !same(context.approver.id, context.employeeId), 409, 'NO_APPROVER', 'An eligible independent recorded manager is required');
  } else if (action === 'withdraw' || action === 'decide') {
    assert(pending(context, submissionId), 409, 'STALE_SUBMISSION', 'Submission is no longer pending');
    const s = context.pendingSubmission;
    if (action === 'withdraw') {
      assert(same(context.employeeId, g.ownerId) && same(context.employeeId, s.submittedByEmployeeId),
        403, 'FORBIDDEN', 'Only the submitting owner may withdraw');
    } else {
      assert(same(context.employeeId, s.approverEmployeeId) && !same(context.employeeId, g.ownerId)
        && !same(context.employeeId, s.submittedByEmployeeId) && context.approver?.eligible === true
        && same(context.approver.id, context.employeeId), 403, 'FORBIDDEN', 'The assigned reviewer is no longer eligible');
      if (input.decision === 'approve') {
        readiness(context); assert(recordMatches(s, context), 409, 'NOT_READY', 'Current definition differs from the submitted snapshot');
      }
    }
  } else if (action === 'activate') {
    assert(context.activationAuthority === true, 403, 'FORBIDDEN', 'Activation is not authorized');
    assert(context.plan.status === 'active' && g.approval === 'approved' && g.approvedVersion === g.version
      && g.approvedSubmissionId && !g.currentSubmissionId && context.approvedRecordValid === true,
      409, 'NOT_APPROVED', 'An active Plan and matching approved current version are required');
    readiness(context);
  }
  return { dependencies: context.dependencies };
}
function capabilities(context) {
  const g = context.goal;
  const query = action => ({ action, submissionId: g.currentSubmissionId, input: {
    expectedVersion: g.version, expectedApprovalRevision: g.approvalRevision, decision: 'request_changes' } });
  function allowed(action) { try { authorizeAction(context, query(action)); return true; } catch { return false; } }
  let blocker = null;
  try { authorizeAction(context, query(g.approval === 'approved' ? 'activate' : 'submit')); }
  catch (error) { blocker = error.code || 'LOCKED'; }
  return { canSubmit: allowed('submit'), canActivate: allowed('activate'), canDecide: allowed('decide'), canWithdraw: allowed('withdraw'), blocker };
}
function buildChange(context, query, newId, now) {
  authorizeAction(context, query);
  const g = context.goal, revision = g.approvalRevision + 1;
  const next = { approvalRevision: revision };
  let submission = null, event = null, activation = null;
  if (query.action === 'submit') {
    const frozen = { planId: g.planId, parentId: g.parentId, title: g.title, description: g.description,
      planTitle: context.plan.title, scope: g.scope, ownerName: g.ownerName, alignmentLabel: context.snapshotAlignmentLabel,
      aggregationMode: g.aggregationMode, ...(g.aggregationConfig ? { snapshotVersion: 2, aggregationConfig: canonicalConfig(g) } : {}), keyResults: material(g, context.keyResults).keyResults };
    submission = { _id: newId(), goalId: g.id, organizationId: context.organizationId, planId: g.planId, version: g.version,
      approvalRevision: revision, ownerEmployeeId: g.ownerId, submittedByEmployeeId: context.employeeId,
      submittedByUserId: context.actorUserId, submittedByName: context.employeeName, approverEmployeeId: context.approver.id,
      approverName: context.approver.name, approverSource: 'reporting_relationship', submittedAt: now,
      contentHash: contentHash(context), snapshot: frozen };
    Object.assign(next, { approval: 'pending', currentSubmissionId: submission._id, approvedVersion: null, approvedSubmissionId: null });
  } else if (query.action === 'withdraw' || query.action === 'decide') {
    const status = query.action === 'withdraw' ? 'withdrawn'
      : { approve: 'approved', request_changes: 'changes_requested', reject: 'rejected' }[query.input.decision];
    event = { submissionId: context.pendingSubmission._id, goalId: g.id, organizationId: context.organizationId,
      actorEmployeeId: context.employeeId, actorUserId: context.actorUserId, version: g.version, approvalRevision: revision,
      status, reason: query.action === 'withdraw' ? null : query.input.reason || null, decidedAt: now };
    Object.assign(next, { approval: status === 'withdrawn' ? 'not_submitted' : status, currentSubmissionId: null,
      approvedVersion: status === 'approved' ? g.version : null, approvedSubmissionId: status === 'approved' ? event.submissionId : null });
  } else {
    next.status = 'active';
    activation = { goalId: g.id, organizationId: context.organizationId, submissionId: g.approvedSubmissionId,
      actorEmployeeId: context.employeeId, actorUserId: context.actorUserId, version: g.version, approvalRevision: revision, activatedAt: now };
  }
  return { next, submission, event, activation };
}
module.exports = { material, contentHash, frozenHash, recordMatches, pending, authorizeAction, capabilities, buildChange };
