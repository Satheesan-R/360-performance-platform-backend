'use strict';
const mongoose = require('mongoose');
class GoalError extends Error {
  constructor(statusCode, code, message) { super(message); this.statusCode = statusCode; this.status = statusCode; this.code = code; }
}
const fail = (status, code, message) => { throw new GoalError(status, code, message); };
const LIMIT = 1e12;
const approvals = ['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected'];
function parseWrite(raw) {
  const bad = () => fail(400, 'INVALID_KEY_RESULT', 'Provide a complete valid Key Result definition and expectedVersion.');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad();
  const keys = ['title', 'type', 'baseline', 'target', 'unit', 'evidenceRequired', 'expectedVersion'];
  if (Object.keys(raw).some(key => !keys.includes(key))) bad();
  const { type, baseline, target, evidenceRequired, expectedVersion } = raw;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const unit = typeof raw.unit === 'string' ? raw.unit.trim() : '';
  if (!title || title.length > 160 || !unit || unit.length > 40 ||
    !['increase', 'decrease', 'milestone'].includes(type) ||
    ![baseline, target].every(value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= LIMIT) ||
    typeof evidenceRequired !== 'boolean' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) bad();
  if (type === 'increase' && target <= baseline || type === 'decrease' && target >= baseline ||
    type === 'milestone' && (baseline !== 0 || target !== 1 || unit !== 'completion')) bad();
  return { definition: { title, type, baseline, target, unit, evidenceRequired }, expectedVersion };
}
function validDefinition(key) {
  try { parseWrite({ title: key.title, type: key.type, baseline: key.startValue, target: key.targetValue,
    unit: key.unit, evidenceRequired: key.evidenceRequired, expectedVersion: 1 }); return true; } catch { return false; }
}
function supportedGoal(goal) {
  return ['assign', 'propose'].includes(goal.creationMode) && mongoose.isObjectIdOrHexString(goal.createdByEmployeeId) &&
    Number.isSafeInteger(goal.version) && goal.version > 0 && ['own_key_results','children_only','blended'].includes(goal.aggregationMode) && approvals.includes(goal.approval);
}
function editable(c) {
  return c.historyKnown === true && c.supported === true && c.goal.version < Number.MAX_SAFE_INTEGER &&
    c.goal.currentSubmissionId == null && c.goal.approvedSubmissionId == null && c.goal.approvedVersion == null &&
    c.goal.status === 'draft' && ['draft', 'active'].includes(c.goal.planStatus) &&
    ['not_submitted', 'changes_requested', 'rejected'].includes(c.goal.approval) &&
    ['own_key_results','children_only','blended'].includes(c.goal.aggregationMode) &&
    c.keyResults.every(key => key.hasCheckIns === false && key.definitionValid === true);
}
function assertVisible(c, id) {
  if (!c || c.canView !== true || c.goal?.id !== String(id)) fail(404, 'GOAL_UNAVAILABLE', 'Goal unavailable.');
}
function assertWrite(c, id, krId, version) {
  assertVisible(c, id);
  const key = krId === null ? null : c.keyResults.find(item => item.id === String(krId));
  if (krId !== null && !key) fail(404, 'KR_UNAVAILABLE', 'Key Result unavailable.');
  if (c.canAdd !== true || key && key.canEdit !== true) fail(403, 'FORBIDDEN', 'Key Result changes are not authorized.');
  if (c.goal.version !== version) fail(409, 'STALE_VERSION', 'Reload the Goal before editing.');
  if (!editable(c)) fail(409, 'MEASUREMENT_LOCKED', 'Key Result definitions are locked.');
}
function validId(id, code = 'GOAL_UNAVAILABLE') {
  if (!mongoose.isObjectIdOrHexString(id)) fail(404, code, code === 'KR_UNAVAILABLE' ? 'Key Result unavailable.' : 'Goal unavailable.');
  return String(id).toLowerCase();
}
module.exports = { GoalError, fail, LIMIT, approvals, parseWrite, validDefinition, supportedGoal, editable, assertVisible, assertWrite, validId };
