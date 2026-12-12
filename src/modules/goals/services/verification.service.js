'use strict';
const mongoose = require('mongoose');
const { assert, same } = require('./check-in.validation');
const { parse, identifier } = require('./verification.validation');
const { authorize, capabilities } = require('./verification.policy');
const { projections, payloadHash, effective } = require('./measurement-history');
function projectRequest({ context: c, key: k, record: r, decision: d }) {
  const p = effective(k);
  return { id: r.id, krId: k.id, goalId: c.goal.id, goalTitle: c.goal.title, krTitle: k.title, title: k.title,
    planId: c.goal.planId, planTitle: c.plan.title, scope: c.goal.scope, ownerId: c.goal.ownerId, ownerName: c.ownerName,
    actorId: r.actorId, actorName: r.actorName, goalVersion: r.goalVersion, version: c.goal.version,
    approvalRevision: c.goal.approvalRevision, checkInRevision: c.goal.checkInRevision, sequence: r.sequence,
    actual: r.actual, comment: r.comment, evidenceLinks: [...r.evidenceLinks], status: r.status, correctsId: r.correctsId,
    submittedAt: r.submittedAt, type: k.type, baseline: k.baseline, target: k.target, unit: k.unit, evidenceRequired: k.evidenceRequired,
    reportedProgress: p.reportedProgress, verifiedProgress: p.verifiedProgress, verifiedActual: p.verifiedActual,
    verificationStatus: p.verificationStatus, ...capabilities(c, k, r),
    decisionReason: d?.reason ?? null, verifierName: d?.verifierName ?? null, decidedAt: d ? d.decidedAt.toISOString() : null };
}
function createVerificationService({ repository }) {
  if (typeof repository?.withWriteContext !== 'function' || typeof repository?.listAuthorized !== 'function') throw new TypeError('Trusted verification repository required');
  function auth(actor) { assert(actor && !actor.purpose && mongoose.isObjectIdOrHexString(actor.id), 401, 'UNAUTHENTICATED', 'Authentication required'); }
  return {
    async list(actor, query = {}) {
      auth(actor); assert(query && !Array.isArray(query) && Object.keys(query).length === 0, 400, 'INVALID_QUERY', 'Verification workspace does not accept query parameters');
      const w = await repository.listAuthorized(actor);
      assert(w?.complete === true && w.self?.id && Array.isArray(w.requests), 403, 'FORBIDDEN', 'Verification workspace unavailable');
      assert(w.requests.length <= 2000, 409, 'SIZE_LIMIT', 'Complete verification workspace exceeds the request limit');
      const seen = new Set();
      for (const { context: c, record: r, decision: d } of w.requests) {
        assert(c.employeeId === w.self.id && same(c.goal.organizationId, c.organizationId) && !seen.has(r.id), 500, 'INCONSISTENT_DATA', 'Verification workspace is inconsistent');
        const self = w.self.id, historical = r.status !== 'pending' && d && same(d.verifierEmployeeId, self);
        const assigned = r.status === 'pending' && c.assignedVerifier?.eligible && same(c.assignedVerifier.id, self)
          && !same(self, r.ownerId) && !same(self, r.actorId) && !same(c.actor.user._id, r.actorUserId);
        assert(c.visible && c.historyComplete && (same(self, r.ownerId) || same(self, r.actorId) || historical || assigned),
          500, 'INCONSISTENT_DATA', 'Verification history scope is inconsistent');
        seen.add(r.id);
      }
      const data = { self: { id: w.self.id, name: w.self.name }, requests: w.requests.map(projectRequest),
        ...(w.unavailableCount ? { availability: 'partially_unavailable', unavailableCount: w.unavailableCount } : {}) };
      assert(Buffer.byteLength(JSON.stringify(data)) <= 8 * 1024 * 1024, 409, 'SIZE_LIMIT', 'Complete verification response exceeds the size limit');
      return data;
    },
    async decide(actor, goalId, krId, checkInId, raw) {
      auth(actor); goalId = identifier(goalId); krId = identifier(krId); checkInId = identifier(checkInId);
      const query = { goalId, krId, checkInId, input: parse(raw) };
      return repository.withWriteContext(actor, query, async (c, commit) => {
        authorize(c, query);
        const k = c.keyResults.find(k => k.id === krId), r = k.history.find(r => r.id === checkInId);
        const p = projections(c.keyResults, { id: r.id, status: query.input.decision });
        const audit = { checkInId: r.id, goalId, keyResultId: krId, planId: c.goal.planId, organizationId: c.organizationId,
          ownerEmployeeId: r.ownerId, actorEmployeeId: r.actorId, actorUserId: r.actorUserId,
          verifierEmployeeId: c.employeeId, verifierUserId: c.actor.user._id, verifierName: c.employeeName,
          decision: query.input.decision, reason: query.input.reason, goalVersion: c.goal.version, sequence: r.sequence,
          checkInRevision: c.goal.checkInRevision + 1, decidedAt: c.now, payloadHash: payloadHash(r) };
        const aggregate = await commit({ record: r, audit, projections: p });
        const selected = p.keys.find(k => k.id === krId);
        return { recordId: r.id, decision: audit.decision, checkInRevision: audit.checkInRevision,
          reportedProgress: aggregate ? aggregate.reported : p.reportedProgress, verifiedProgress: aggregate ? aggregate.verified : p.verifiedProgress,
          ...(aggregate ? { verificationIncomplete:aggregate.verificationIncomplete } : {}), krReportedProgress: selected.reportedProgress,
          krVerifiedProgress: selected.verifiedProgress, simulated: false };
      });
    },
  };
}
module.exports = { createVerificationService, projectRequest };
