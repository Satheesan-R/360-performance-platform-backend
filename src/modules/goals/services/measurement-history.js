'use strict';
const crypto = require('crypto');
const { assert, same, integer, validId, validDefinition, progress, safeEvidenceLink } = require('./check-in.validation');
function normalizeRecord(raw) {
  const id = value => validId(value) ? String(value) : null;
  const timestamp = raw.createdAt instanceof Date && Number.isFinite(raw.createdAt.getTime()) ? raw.createdAt.toISOString() : null;
  return { id: id(raw._id), goalId: id(raw.goalId), krId: id(raw.keyResultId), planId: id(raw.planId), organizationId: id(raw.organizationId),
    ownerId: id(raw.ownerEmployeeId), actorId: id(raw.actorEmployeeId), actorUserId: id(raw.updatedBy), actorName: raw.actorName,
    goalVersion: raw.goalVersion, sequence: raw.sequence, actual: raw.value, comment: raw.note, evidenceLinks: raw.evidenceLinks,
    status: raw.status, correctsId: raw.correctsId == null ? null : id(raw.correctsId) || '__invalid__', submittedAt: timestamp };
}
function payloadHash(r) {
  return crypto.createHash('sha256').update(JSON.stringify({
    id: r.id, goalId: r.goalId, krId: r.krId, planId: r.planId, organizationId: r.organizationId,
    ownerId: r.ownerId, actorId: r.actorId, actorUserId: r.actorUserId, actorName: r.actorName,
    goalVersion: r.goalVersion, sequence: r.sequence, actual: r.actual, comment: r.comment,
    evidenceLinks: r.evidenceLinks, correctsId: r.correctsId, submittedAt: r.submittedAt,
  })).digest('hex');
}
function evidenceValid(k, r) {
  return Array.isArray(r.evidenceLinks) && r.evidenceLinks.length <= 5
    && r.evidenceLinks.every(safeEvidenceLink) && (!k.evidenceRequired || r.evidenceLinks.length > 0);
}
function effective(k, records = k.history) {
  let reported = null, verified = null;
  for (const r of records) {
    if (r.status !== 'rejected' && (!reported || r.sequence > reported.sequence)) reported = r;
    if (r.status === 'accepted' && (!verified || r.sequence > verified.sequence)) verified = r;
  }
  return { actual: reported ? reported.actual : k.baseline, progress: progress(reported ? reported.actual : k.baseline, k),
    reportedActual: reported?.actual ?? null, reportedProgress: progress(reported?.actual ?? k.baseline, k),
    verifiedActual: verified?.actual ?? null, verifiedProgress: progress(verified?.actual ?? k.baseline, k),
    verificationStatus: verified ? 'verified' : 'unverified',
    verificationIncomplete: !verified || reported?.sequence !== verified.sequence };
}
function projections(keys, replacement = null) {
  const rows = keys.map(k => ({ id: k.id, ...effective(k, replacement ? k.history.map(r => r.id === replacement.id ? { ...r, status: replacement.status } : r) : k.history) }));
  const accepted = rows.filter(k => k.verificationStatus === 'verified').length;
  return { keys: rows, reportedProgress: rows.reduce((sum, k) => sum + k.reportedProgress, 0) / rows.length,
    verifiedProgress: rows.reduce((sum, k) => sum + k.verifiedProgress, 0) / rows.length,
    verificationIncomplete: rows.some(k => k.verificationIncomplete),
    verificationStatus: accepted === 0 ? 'unverified' : accepted === rows.length ? 'verified' : 'partially_verified' };
}
function validateHistory(c, { checkCaches = true } = {}) {
  const ids = new Set(), audits = new Map(), revisions = new Set();
  assert(Array.isArray(c.keyResults) && (c.keyResults.length > 0 || c.goal.aggregationMode === 'children_only') && c.definitionComplete === true, 409, 'INVALID_DEFINITION', 'Complete own Key Result definitions are required');
  assert(Array.isArray(c.verificationDecisions || []), 409, 'HISTORY_UNAVAILABLE', 'Verification provenance unavailable');
  for (const d of c.verificationDecisions || []) {
    assert(validId(d.checkInId) && !audits.has(String(d.checkInId)) && integer(d.checkInRevision) && d.checkInRevision > 0
      && !revisions.has(d.checkInRevision) && d.checkInRevision <= c.goal.checkInRevision,
    409, 'INVALID_HISTORY', 'Verification decision history is inconsistent');
    audits.set(String(d.checkInId), d); revisions.add(d.checkInRevision);
  }
  let total = 0, terminals = 0;
  for (const k of c.keyResults) {
    assert(validId(k.id) && !ids.has(k.id) && same(k.goalId, c.goal.id) && same(k.organizationId, c.organizationId)
      && same(k.planId, c.goal.planId) && validDefinition(k), 409, 'INVALID_DEFINITION', 'Key Result definitions are inconsistent');
    ids.add(k.id);
    assert(Array.isArray(k.history) && integer(k.checkInCount) && k.history.length === k.checkInCount, 409, 'HISTORY_UNAVAILABLE', 'Complete submission history is required');
    let previous = null;
    for (const r of [...k.history].sort((a, b) => a.sequence - b.sequence)) {
      total++;
      assert(validId(r.id) && !ids.has(r.id) && same(r.krId, k.id) && same(r.goalId, c.goal.id)
        && same(r.organizationId, c.organizationId) && same(r.planId, c.goal.planId) && same(r.ownerId, c.goal.ownerId)
        && validId(r.actorId) && same(r.actorId, r.ownerId) && validId(r.actorUserId) && r.goalVersion === c.goal.version && r.sequence === (previous?.sequence ?? 0) + 1
        && ['pending', 'accepted', 'rejected'].includes(r.status) && typeof r.actorName === 'string' && r.actorName.trim() && r.actorName.length <= 200
        && typeof r.comment === 'string' && r.comment.length <= 2000 && Array.isArray(r.evidenceLinks)
        && r.evidenceLinks.length <= 5 && r.evidenceLinks.every(link => typeof link === 'string' && link.length <= 2048)
        && (r.correctsId === null || same(r.correctsId, previous?.id) && r.comment.trim())
        && typeof r.submittedAt === 'string' && Number.isFinite(Date.parse(r.submittedAt))
        && new Date(r.submittedAt).toISOString() === r.submittedAt,
      409, 'INVALID_HISTORY', 'Historical submission metadata requires review');
      try { progress(r.actual, k); } catch { assert(false, 409, 'INVALID_HISTORY', 'Historical measurement is invalid'); }
      const d = audits.get(r.id);
      if (r.status === 'pending') assert(!d, 409, 'INVALID_HISTORY', 'Pending submission already has a decision');
      else {
        terminals++;
        assert(d && same(d.goalId, r.goalId) && same(d.keyResultId, r.krId) && same(d.planId, r.planId)
          && same(d.organizationId, r.organizationId) && same(d.ownerEmployeeId, r.ownerId)
          && same(d.actorEmployeeId, r.actorId) && same(d.actorUserId, r.actorUserId)
          && validId(d.verifierEmployeeId) && validId(d.verifierUserId)
          && !same(d.verifierEmployeeId, r.ownerId) && !same(d.verifierEmployeeId, r.actorId) && !same(d.verifierUserId, r.actorUserId)
          && d.goalVersion === r.goalVersion && d.sequence === r.sequence && d.decision === r.status
          && typeof d.verifierName === 'string' && d.verifierName.trim() && d.verifierName.length <= 200
          && typeof d.reason === 'string' && d.reason.length <= 1000 && (d.decision !== 'rejected' || d.reason.trim())
          && d.decidedAt instanceof Date && Number.isFinite(d.decidedAt.getTime()) && d.decidedAt >= new Date(r.submittedAt)
          && d.payloadHash === payloadHash(r), 409, 'INVALID_HISTORY', 'Independent terminal decision provenance is unavailable');
        if (r.status === 'accepted') assert(evidenceValid(k, r), 409, 'INVALID_HISTORY', 'Accepted evidence provenance is invalid');
      }
      ids.add(r.id); previous = r;
    }
    if (checkCaches) assert(k.currentValue === effective(k).actual, 409, 'INVALID_HISTORY', 'Reported cache does not match history');
  }
  assert(terminals === audits.size && total === c.historyCount && total + terminals === c.goal.checkInRevision,
    409, 'HISTORY_UNAVAILABLE', 'Shared revision does not match submissions and independent decisions');
  return true;
}
module.exports = { normalizeRecord, payloadHash, evidenceValid, effective, projections, validateHistory };
