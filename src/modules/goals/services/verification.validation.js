'use strict';
const { assert, identifier, integer } = require('./check-in.validation');
function parse(raw) {
  const fields = ['decision', 'reason', 'confirmed', 'expectedVersion', 'expectedApprovalRevision', 'expectedCheckInRevision', 'expectedSequence'];
  assert(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every(k => fields.includes(k)), 400, 'INVALID_INPUT', 'Unexpected verification input');
  assert(['accepted', 'rejected'].includes(raw.decision) && raw.confirmed === true
    && typeof raw.reason === 'string' && raw.reason.trim().length <= 1000
    && (raw.decision !== 'rejected' || raw.reason.trim()), 400, 'INVALID_DECISION', 'Confirm the exact submission and provide a rejection reason when required');
  assert(Number.isSafeInteger(raw.expectedVersion) && raw.expectedVersion > 0 && integer(raw.expectedApprovalRevision)
    && integer(raw.expectedCheckInRevision) && Number.isSafeInteger(raw.expectedSequence) && raw.expectedSequence > 0,
  400, 'INVALID_VERSION', 'Valid definition, approval, check-in revisions and sequence are required');
  return { ...raw, reason: raw.reason.trim() };
}
module.exports = { parse, identifier };
