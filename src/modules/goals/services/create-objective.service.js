const { parseQuery, parseCreate } = require('./create-objective.validation');
const { creationOptions, authorizeSelection, name } = require('./create-objective.policy');
const { fail } = require('./validation');

function createObjectiveService({ repository }) {
  if (typeof repository?.loadContext !== 'function' || typeof repository?.withWriteContext !== 'function') {
    throw new TypeError('Trusted policy context and guarded write repository required');
  }
  return {
    async options(actor, raw) {
      if (!actor) fail('Authentication required', 401);
      const query = parseQuery(raw);
      return creationOptions(await repository.loadContext(actor, query), query);
    },
    async create(actor, raw) {
      if (!actor) fail('Authentication required', 401);
      const query = parseCreate(raw);
      return repository.withWriteContext(actor, query, async (snapshot, insertDraft) => {
        const { ctx, plan, selected } = authorizeSelection(snapshot, query);
        const draft = { title: query.title, description: query.description, planId: String(plan._id), scope: query.scope,
          ownerId: String(selected.owner._id), departmentId: selected.departmentId ? String(selected.departmentId) : null,
          teamId: selected.teamId ? String(selected.teamId) : null, parentId: query.parentId || null,
          standaloneReason: query.standaloneReason || null, organizationId: String(ctx.organization._id),
          createdByUserId: String(ctx.user._id), createdByEmployeeId: String(ctx.employee._id), creationMode: query.mode,
          status: 'draft', approval: 'not_submitted', aggregationMode: 'own_key_results',
          reportedProgress: 0, verifiedProgress: null, version: 1 };
        const saved = await insertDraft(draft);
        if (!saved?.id) throw new Error('Missing persisted Goal identifier');
        return { id: String(saved.id), title: draft.title, description: draft.description, planId: draft.planId,
          planTitle: plan.name, scope: draft.scope, ownerId: draft.ownerId, ownerName: name(selected.owner),
          departmentId: draft.departmentId, teamId: draft.teamId, parentId: draft.parentId,
          standaloneReason: draft.standaloneReason, status: draft.status, approval: draft.approval,
          aggregationMode: draft.aggregationMode, reportedProgress: 0, verifiedProgress: null, version: 1, canViewDetails: false };
      });
    },
  };
}
module.exports = { createObjectiveService };
