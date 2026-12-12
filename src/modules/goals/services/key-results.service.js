'use strict';
const { GoalError, editable, assertVisible, assertWrite, parseWrite, validId } = require('./key-result.validation');
function project(context) {
  const g = context.goal, canEdit = editable(context);
  return { id: g.id, title: g.title, description: g.description, planId: g.planId, planTitle: g.planTitle, planStatus: g.planStatus,
    scope: g.scope, ownerId: g.ownerId, ownerName: g.ownerName, status: g.status, approval: g.approval,
    reportedProgress: g.reportedProgress, verifiedProgress: g.verifiedProgress ?? null, ...(g.verificationStatus ? { verificationStatus: g.verificationStatus } : {}), canViewDetails: true, version: g.version,
    aggregationMode: g.aggregationMode, ...(typeof g.verificationIncomplete === 'boolean' ? {verificationIncomplete:g.verificationIncomplete} : {}), parent: context.authorizedParent, alignment: g.alignment, standaloneReason: g.standaloneReason,
    access: { addKR: canEdit && context.canAdd === true },
    keyResults: context.keyResults.map(key => ({ id: key.id, title: key.title, type: key.type, baseline: key.baseline, target: key.target,
      unit: key.unit, evidenceRequired: key.evidenceRequired, hasCheckIns: key.hasCheckIns, canEdit: canEdit && key.canEdit === true,
      reportedActual: key.reportedActual, verifiedActual: key.verifiedActual ?? null, reportedProgress: key.reportedProgress, verifiedProgress: key.verifiedProgress ?? null,
      ...(key.verificationStatus ? { verificationStatus: key.verificationStatus } : {}) })) };
}
function createKeyResultsService({ repository }) {
  if (typeof repository?.loadDetail !== 'function' || typeof repository?.withWriteContext !== 'function') throw new TypeError('Trusted repository required');
  const auth = actor => { if (!actor) throw new GoalError(401, 'UNAUTHENTICATED', 'Authentication required.'); };
  async function write(actor, goalId, krId, raw) {
    auth(actor); goalId = validId(goalId); if (krId !== null) krId = validId(krId, 'KR_UNAVAILABLE');
    const { definition, expectedVersion } = parseWrite(raw);
    return repository.withWriteContext(actor, { goalId, krId, expectedVersion }, async (context, save) => {
      assertWrite(context, goalId, krId, expectedVersion);
      const next = await save(definition);
      assertVisible(next, goalId);
      if (next.goal.version !== expectedVersion + 1) throw new Error('Write failed to advance Goal business version');
      return project(next);
    });
  }
  return { async get(actor, goalId) { auth(actor); goalId = validId(goalId); const c = await repository.loadDetail(actor, goalId); assertVisible(c, goalId); return project(c); },
    add: (actor, goalId, raw) => write(actor, goalId, null, raw),
    edit: (actor, goalId, krId, raw) => write(actor, goalId, krId, raw) };
}
module.exports = { createKeyResultsService, project };
