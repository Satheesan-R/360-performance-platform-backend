'use strict';
const mongoose = require('mongoose');
const { parseWrite } = require('./key-result.validation');
const { measurementProgress } = require('./validation');
class CheckInError extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, statusCode: status, code }); }
}
const assert = (ok, status, code, message) => { if (!ok) throw new CheckInError(status, code, message); };
const same = (a, b) => a != null && b != null && String(a) === String(b);
const integer = n => Number.isSafeInteger(n) && n >= 0;
const bounded = n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e12;
const validId = id => mongoose.isObjectIdOrHexString(id);
function identifier(id) {
  assert(typeof id === 'string' && validId(id), 404, 'UNAVAILABLE', 'Goal or Key Result unavailable');
  return id.toLowerCase();
}
function validDefinition(k) {
  try { parseWrite({ title: k.title, type: k.type, baseline: k.baseline, target: k.target,
    unit: k.unit, evidenceRequired: k.evidenceRequired, expectedVersion: 1 }); return true; } catch { return false; }
}
function progress(actual, k) {
  assert(validDefinition(k) && bounded(actual) && (k.type !== 'milestone' || actual === 0 || actual === 1),
    400, 'INVALID_MEASUREMENT', 'Provide a finite absolute measurement valid for this Key Result');
  return measurementProgress({ type: k.type, startValue: k.baseline, targetValue: k.target, currentValue: actual });
}
function safeEvidenceLink(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value) || !/^https:\/\//i.test(value)) return false;
  try { const u = new URL(value); return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password; } catch { return false; }
}
function parse(raw, k) {
  const fields = ['actual', 'comment', 'evidenceLinks', 'correctsId', 'expectedVersion', 'expectedApprovalRevision', 'expectedCheckInRevision'];
  assert(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every(key => fields.includes(key)),
    400, 'INVALID_INPUT', 'Unexpected check-in input');
  assert(bounded(raw.actual), 400, 'INVALID_MEASUREMENT', 'Actual must be a finite JSON number within the supported range');
  const comment = raw.comment === undefined ? '' : raw.comment;
  const links = raw.evidenceLinks === undefined ? [] : raw.evidenceLinks;
  assert(typeof comment === 'string' && comment.trim().length <= 2000, 400, 'INVALID_COMMENT', 'Comment must contain at most 2000 characters');
  assert(Array.isArray(links) && links.length <= 5 && links.every(link => typeof link === 'string' && safeEvidenceLink(link.trim())),
    400, 'INVALID_EVIDENCE', 'Use up to five HTTPS links without whitespace, backslashes or credentials');
  assert(raw.correctsId === undefined || typeof raw.correctsId === 'string' && validId(raw.correctsId),
    400, 'INVALID_CORRECTION', 'Invalid correction reference');
  assert(Number.isSafeInteger(raw.expectedVersion) && raw.expectedVersion > 0 && integer(raw.expectedApprovalRevision)
    && integer(raw.expectedCheckInRevision), 400, 'INVALID_VERSION', 'Valid definition, approval and check-in revisions are required');
  const input = { ...raw, comment: comment.trim(), evidenceLinks: [...new Set(links.map(link => link.trim()))] };
  if (input.correctsId !== undefined) input.correctsId = input.correctsId.toLowerCase();
  if (k) {
    progress(input.actual, k);
    assert(!k.evidenceRequired || input.evidenceLinks.length > 0, 400, 'EVIDENCE_REQUIRED', 'Evidence is required for this Key Result');
  }
  return input;
}
function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const parsed = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? parsed : NaN;
}
function businessDate(now, timezone) {
  assert(now instanceof Date && Number.isFinite(now.getTime()) && typeof timezone === 'string' && timezone.trim(),
    409, 'BUSINESS_DATE_UNAVAILABLE', 'A configured organization business timezone is required');
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const part = key => parts.find(item => item.type === key).value;
    return part('year') + '-' + part('month') + '-' + part('day');
  } catch { throw new CheckInError(409, 'BUSINESS_DATE_UNAVAILABLE', 'Organization business timezone is invalid'); }
}
function inWindow(plan, date) {
  const start = day(plan.startDate), end = day(plan.endDate), current = day(date);
  return plan.status === 'active' && [start, end, current].every(Number.isFinite) && end >= start
    && integer(plan.graceDays) && plan.graceDays <= 365 && current >= start && current <= end + plan.graceDays * 86400000;
}
module.exports = { CheckInError, assert, same, integer, bounded, validId, identifier, validDefinition, progress, safeEvidenceLink, parse, day, businessDate, inWindow };
