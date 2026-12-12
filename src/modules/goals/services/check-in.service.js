'use strict';
const mongoose = require('mongoose');
const { assert, integer, identifier, parse, validDefinition, progress } = require('./check-in.validation');
const { projections } = require('./measurement-history');
const { LIMITS, effective, authorize, capability } = require('./check-in.policy');
const projectRecord = r => ({ id: r.id, krId: r.krId, sequence: r.sequence, actual: r.actual,
  comment: r.comment, evidenceLinks: [...r.evidenceLinks], status: r.status, correctsId: r.correctsId,
  actorName: r.actorName, submittedAt: r.submittedAt });
function projectGoal(c) {
  const g = c.goal, caps = capability(c), graphGoal = c.aggregationContext?.goals.find(x => x.id === g.id), aggregate = graphGoal?.currentProgress;
  const effectiveRequired = g.aggregationMode !== 'own_key_results';
  const validHistory = c.historyComplete === true;
  const keyResults = c.keyResults.map(k => {
    const valid = validDefinition(k), current = validHistory && valid ? effective(k) : null;
    return { id: k.id, title: typeof k.title === 'string' ? k.title : '', type: valid ? k.type : null,
      baseline: valid ? k.baseline : null, target: valid ? k.target : null, unit: valid ? k.unit : null,
      evidenceRequired: typeof k.evidenceRequired === 'boolean' ? k.evidenceRequired : null,
      reportedActual: current?.actual ?? null, reportedProgress: current?.progress ?? null,
      verifiedActual: c.verificationSupported && current ? current.verifiedActual : null,
      verifiedProgress: c.verificationSupported && current ? current.verifiedProgress : null,
      ...(c.verificationSupported && current ? { verificationStatus: current.verificationStatus } : {}), hasCheckIns: validHistory ? k.history.length > 0 : null,
      canEdit: false, canCheckIn: caps.canCheckIn, blocker: caps.blocker,
      history: validHistory ? [...k.history].sort((a, b) => b.sequence - a.sequence).map(projectRecord) : null };
  });
  return { id: g.id, title: g.title, planId: g.planId, planTitle: c.plan.title, scope: g.scope,
    ownerId: g.ownerId, ownerName: c.employeeName, canViewDetails: c.canViewDetails === true, status: g.status,
    version: Number.isSafeInteger(g.version) && g.version > 0 ? g.version : null,
    approvalRevision: integer(g.approvalRevision) ? g.approvalRevision : null,
    checkInRevision: integer(g.checkInRevision) ? g.checkInRevision : null,
    canCheckIn: caps.canCheckIn, blocker: caps.blocker, historyComplete: validHistory,
    reportedProgress: aggregate ? aggregate.reported : effectiveRequired ? null : validHistory && keyResults.length && keyResults.every(k => k.reportedProgress !== null)
      ? keyResults.reduce((sum, k) => sum + k.reportedProgress, 0) / keyResults.length : null,
    verifiedProgress: aggregate ? aggregate.verified : effectiveRequired ? null : c.verificationSupported && validHistory ? projections(c.keyResults).verifiedProgress : null,
    ...(aggregate ? { verificationIncomplete:aggregate.verificationIncomplete } : {}),
    ...(c.verificationSupported && validHistory ? { verificationStatus: graphGoal ? graphGoal.effectiveVerificationStatus : projections(c.keyResults).verificationStatus } : {}), keyResults };
}
function createCheckInService({ repository, newId = () => String(new mongoose.Types.ObjectId()) }) {
  if (typeof repository?.listAuthorized !== 'function' || typeof repository?.withWriteContext !== 'function' || typeof newId !== 'function') throw new TypeError('Trusted check-in repository required');
  function auth(actor) { assert(actor && !actor.purpose && mongoose.isObjectIdOrHexString(actor.id), 401, 'UNAUTHENTICATED', 'Authentication required'); }
  return {
    async list(actor, query = {}) {
      auth(actor);
      assert(query && !Array.isArray(query) && Object.keys(query).length === 0, 400, 'INVALID_QUERY', 'Check-in workspace does not accept query parameters');
      const w = await repository.listAuthorized(actor);
      assert(w?.self?.id && typeof w.self.name === 'string' && Array.isArray(w.contexts), 403, 'FORBIDDEN', 'Check-in workspace unavailable');
      assert(w.contexts.length <= LIMITS.goals, 409, 'SIZE_LIMIT', 'Complete check-in workspace exceeds the Goal limit');
      const ids = new Set();
      for (const c of w.contexts) {
        assert(c.employeeId === w.self.id && c.goal.ownerId === w.self.id && c.goal.organizationId === c.organizationId && c.visible === true && !ids.has(c.goal.id),
          500, 'INCONSISTENT_DATA', 'Check-in workspace is inconsistent');
        ids.add(c.goal.id);
      }
      const result = { self: { id: w.self.id, name: w.self.name }, goals: w.contexts.map(projectGoal) };
      assert(Buffer.byteLength(JSON.stringify(result)) <= LIMITS.bytes, 409, 'SIZE_LIMIT', 'Complete check-in workspace exceeds the response limit');
      return result;
    },
    async submit(actor, goalId, krId, raw) {
      auth(actor); goalId = identifier(goalId); krId = identifier(krId);
      const input = parse(raw), query = { goalId, krId, input };
      return repository.withWriteContext(actor, query, async (c, commit) => {
        authorize(c, query);
        const k = c.keyResults.find(key => key.id === krId);
        const validated = parse(input, k);
        const latest = k.history.reduce((last, r) => !last || r.sequence > last.sequence ? r : last, null);
        if (validated.correctsId !== undefined) assert(latest?.id === validated.correctsId && validated.comment.length > 0,
          409, 'INVALID_CORRECTION', 'Correct only the latest record and explain the correction');
        const sequence = (latest?.sequence ?? 0) + 1;
        assert(Number.isSafeInteger(sequence), 409, 'REVISION_LIMIT', 'Sequence limit reached');
        const record = { id: newId(), krId, sequence, actual: validated.actual, comment: validated.comment,
          evidenceLinks: validated.evidenceLinks, status: 'pending', correctsId: validated.correctsId ?? null,
          actorName: c.employeeName, submittedAt: c.now.toISOString() };
        const krReportedProgress = progress(record.actual, k);
        const reportedProgress = c.keyResults.reduce((sum, item) => sum + (item.id === krId ? krReportedProgress : effective(item).progress), 0) / c.keyResults.length;
        const aggregate = await commit({ kr: k, record, krReportedProgress, reportedProgress });
        return { record: projectRecord(record), reportedProgress: aggregate ? aggregate.reported : reportedProgress, ...(aggregate ? { verifiedProgress:aggregate.verified,verificationIncomplete:aggregate.verificationIncomplete } : {}), krReportedProgress, checkInRevision: c.goal.checkInRevision + 1, simulated: false };
      });
    },
  };
}
module.exports = { createCheckInService, projectGoal, projectRecord };
