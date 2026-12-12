'use strict';

const {
  assert
} = require('./check-in.validation');
const {
  validateProposal,
  validateConfig,
  validateProjection
} = require('./aggregation-engine');
const rev = n => Number.isSafeInteger(n) && n >= 0;
function parse(b) {
  assert(b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === 6 && ['configuration', 'reason', 'confirmed', 'expectedVersion', 'expectedApprovalRevision', 'expectedCheckInRevision'].every(k => Object.prototype.hasOwnProperty.call(b, k)), 400, 'INVALID_INPUT', 'Unexpected fields.');
  validateConfig(b.configuration);
  assert(b.confirmed === true && typeof b.reason === 'string' && b.reason.trim() && b.reason.trim().length <= 1000 && [b.expectedVersion, b.expectedApprovalRevision, b.expectedCheckInRevision].every(rev) && b.expectedVersion > 0, 400, 'INVALID_INPUT', 'Confirm configuration, reason and versions.');
  return {
    ...b,
    reason: b.reason.trim()
  };
}
function context(c, id) {
  assert(c?.visible === true && c.employeeId && c.organizationId && c.goal?.id === id && c.goal.organizationId === c.organizationId && c.plan?.id === c.goal.planId && c.plan.organizationId === c.organizationId, 404, 'UNAVAILABLE', 'Goal unavailable.');
  return c.goal;
}
const editable = (c, g) => c.canConfigure === true && c.storageReady !== false && g.status === 'draft' && ['draft', 'active'].includes(c.plan.status) && ['not_submitted', 'changes_requested', 'rejected'].includes(g.approval) && !g.currentSubmissionId && c.historyComplete === true && c.noCheckIns === true && c.childrenComplete === true && c.definitionValid === true;
function cleanProgress(p) {
  validateProjection(p);
  return {
    reported: p.reported,
    verified: p.verified,
    verificationIncomplete: p.verificationIncomplete
  };
}
function project(c, g) {
  validateConfig(g.configuration);
  validateProjection(g.ownProgress);
  validateProjection(g.currentProgress);
  assert(Array.isArray(c.children), 409, 'INCOMPLETE_GRAPH', 'Child data unavailable.');
  const children = c.children.filter(x => x.authorized === true && x.parentId === g.id && x.planId === g.planId && x.organizationId === c.organizationId);
  const ids = new Set(children.map(x => x.id));
  assert(ids.size === children.length, 409, 'INVALID_GRAPH', 'Duplicate child records.');
  const complete = c.childrenComplete === true && g.configuration.children.every(x => ids.has(x.goalId));
  assert(complete || g.configuration.children.length === 0, 403, 'UNAVAILABLE', 'Configuration includes unavailable contributors.');
  return {
    goalId: g.id,
    title: g.title,
    scope: g.scope,
    status: g.status,
    planId: g.planId,
    planTitle: c.plan.title,
    planStatus: c.plan.status,
    approval: g.approval,
    version: g.version,
    approvalRevision: g.approvalRevision,
    checkInRevision: g.checkInRevision,
    canConfigure: editable(c, g) && complete,
    childrenComplete: complete,
    ownKRCount: g.ownKRCount,
    ownProgress: cleanProgress(g.ownProgress),
    currentProgress: cleanProgress(g.currentProgress),
    current: g.configuration,
    children: children.map(x => ({
      id: x.id,
      title: x.title,
      scope: x.scope,
      status: x.status,
      parentId: g.id,
      planId: g.planId,
      canContribute: x.canContribute === true && ['active', 'completed'].includes(x.status),
      progress: cleanProgress(x.currentProgress)
    })),
    blocker: editable(c, g) && complete ? null : 'Read-only or incomplete context. Active/approved revision needs separate workflow.'
  };
}
function createAggregationService({
  repository,
  clock = () => new Date().toISOString()
}) {
  if (typeof repository?.getContext !== 'function' || typeof repository?.withWriteContext !== 'function') throw Error('Trusted adapters required');
  return {
    async get(actor, id) {
      assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required.');
      const c = await repository.getContext(actor, id);
      return project(c, context(c, id));
    },
    async save(actor, id, raw) {
      assert(actor, 401, 'UNAUTHENTICATED', 'Authentication required.');
      const b = parse(raw);
      return repository.withWriteContext(actor, id, async (c, commit) => {
        const g = context(c, id);
        assert(c.canConfigure === true, 403, 'FORBIDDEN', 'Configuration not authorized.');
        assert(editable(c, g), 409, 'LOCKED', 'Only eligible unsubmitted drafts may change.');
        assert(g.version === b.expectedVersion && g.approvalRevision === b.expectedApprovalRevision && g.checkInRevision === b.expectedCheckInRevision && rev(g.version + 1), 409, 'STALE_VERSION', 'Reload configuration.');
        validateProposal(g, b.configuration, c.children);
        const canonical = x => JSON.stringify({
          mode: x.mode,
          ownShareBps: x.ownShareBps,
          childShareBps: x.childShareBps,
          children: [...x.children].sort((a, b) => a.goalId.localeCompare(b.goalId)).map(y => ({
            goalId: y.goalId,
            weightBps: y.weightBps
          }))
        });
        assert(canonical(g.configuration) !== canonical(b.configuration), 400, 'NO_CHANGE', 'No configuration change.');
        await commit({
          goal: g,
          configuration: b.configuration,
          version: g.version + 1,
          audit: {
            goalId: id,
            organizationId: c.organizationId,
            actorId: c.employeeId,
            fromVersion: g.version,
            toVersion: g.version + 1,
            previous: g.configuration,
            proposed: b.configuration,
            reason: b.reason,
            createdAt: clock()
          }
        });
        return {
          version: g.version + 1,
          configuration: b.configuration,
          simulated: false
        };
      }, b);
    }
  };
}
module.exports = {
  createAggregationService,
  parse
};
