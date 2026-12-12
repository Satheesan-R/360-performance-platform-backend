'use strict';
const mongoose = require('mongoose');
const { parseWrite } = require('./key-result.validation');
class ApprovalError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.statusCode = status; this.code = code; }
}
const fail = (status, code, message) => { throw new ApprovalError(status, code, message); };
const assert = (ok, status, code, message) => { if (!ok) fail(status, code, message); };
const same = (a, b) => a != null && b != null && String(a) === String(b);
const validId = value => mongoose.isObjectIdOrHexString(value);
function identifier(value) {
  assert(typeof value === 'string' && validId(value), 404, 'UNAVAILABLE', 'Goal or submission unavailable');
  return value.toLowerCase();
}
function parse(action, raw) {
  assert(['submit', 'decide', 'withdraw', 'activate'].includes(action), 400, 'INVALID_INPUT', 'Invalid approval action');
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 400, 'INVALID_INPUT', 'Invalid approval input');
  const fields = ['expectedVersion', 'expectedApprovalRevision', ...(action === 'decide' ? ['decision', 'reason', 'confirmed'] : [])];
  assert(Object.keys(raw).every(key => fields.includes(key)), 400, 'INVALID_INPUT', 'Unexpected approval input');
  assert(Number.isSafeInteger(raw.expectedVersion) && raw.expectedVersion > 0 && Number.isSafeInteger(raw.expectedApprovalRevision)
    && raw.expectedApprovalRevision >= 0, 400, 'INVALID_VERSION', 'Valid business and approval revisions required');
  const input = { expectedVersion: raw.expectedVersion, expectedApprovalRevision: raw.expectedApprovalRevision };
  if (action === 'decide') {
    assert(['approve', 'request_changes', 'reject'].includes(raw.decision) && raw.confirmed === true, 400, 'INVALID_DECISION', 'Confirm the selected decision');
    assert(raw.reason === undefined || typeof raw.reason === 'string', 400, 'INVALID_REASON', 'Decision reason must be text');
    const reason = (raw.reason || '').trim();
    assert(reason.length <= 1000 && (raw.decision === 'approve' || reason.length > 0), 400, 'INVALID_REASON', 'A reason is required for changes or rejection');
    Object.assign(input, { decision: raw.decision, reason, confirmed: true });
  }
  return input;
}
function validKR(key) {
  try { parseWrite({ title: key.title, type: key.type, baseline: key.baseline, target: key.target,
    unit: key.unit, evidenceRequired: key.evidenceRequired, expectedVersion: 1 }); return true; } catch { return false; }
}
function workflowReady(goal) {
  if (!Number.isSafeInteger(goal.approvalRevision) || goal.approvalRevision < 0 || !Number.isSafeInteger(goal.version) || goal.version < 1
    || !Object.hasOwn(goal, 'currentSubmissionId') || !Object.hasOwn(goal, 'approvedSubmissionId') || !Object.hasOwn(goal, 'approvedVersion')) return false;
  if (goal.approval === 'pending') return validId(goal.currentSubmissionId) && goal.approvedSubmissionId === null && goal.approvedVersion === null;
  if (goal.approval === 'approved') return goal.currentSubmissionId === null && validId(goal.approvedSubmissionId) && goal.approvedVersion === goal.version;
  return ['not_submitted', 'changes_requested', 'rejected'].includes(goal.approval) && goal.currentSubmissionId === null
    && goal.approvedSubmissionId === null && goal.approvedVersion === null;
}
function readiness(context) {
  assert(context.ownerEligible === true && context.alignmentValid === true && context.definitionComplete === true,
    409, 'NOT_READY', 'Goal ownership, definition or alignment is not ready');
  assert(['own_key_results','children_only','blended'].includes(context.goal.aggregationMode) && Array.isArray(context.keyResults)
    && (context.goal.aggregationMode === 'children_only' || context.keyResults.length > 0) && context.keyResults.every(key => validId(key.id) && validKR(key))
    && new Set(context.keyResults.map(key => String(key.id))).size === context.keyResults.length, 409, 'INVALID_MEASUREMENTS', 'At least one complete own Key Result is required');
  assert(!context.goal.aggregationConfig && context.goal.aggregationMode === 'own_key_results' || context.aggregationReady === true,
    409, 'INVALID_CONFIG', 'Complete eligible aggregation configuration required');
  assert(context.noHistoricalCheckIns === true, 409, 'HISTORY_LOCK', 'Measurements or unavailable history prevent this transition');
}
module.exports = { ApprovalError, fail, assert, same, validId, identifier, parse, validKR, workflowReady, readiness };
