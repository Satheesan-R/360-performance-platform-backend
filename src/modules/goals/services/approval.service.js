'use strict';
const mongoose = require('mongoose');
const { assert, identifier, parse } = require('./approval.validation');
const { buildChange } = require('./approval.policy');
function createApprovalService({ repository, newId = () => new mongoose.Types.ObjectId(), clock = () => new Date() }) {
  if (typeof repository?.withWriteContext !== 'function' || typeof repository?.listAuthorized !== 'function') throw new TypeError('Trusted approval repository required');
  const auth = actor => assert(actor && !actor.purpose && typeof actor.id === 'string' && mongoose.isObjectIdOrHexString(actor.id),
    401, 'UNAUTHENTICATED', 'Authentication required');
  return {
    async list(actor, query = {}) {
      auth(actor); assert(query && typeof query === 'object' && !Array.isArray(query) && Object.keys(query).length === 0, 400, 'INVALID_QUERY', 'Approval workspace accepts no query');
      const workspace = await repository.listAuthorized(actor);
      assert(workspace?.self && mongoose.isObjectIdOrHexString(workspace.self.id) && typeof workspace.self.name === 'string'
        && Array.isArray(workspace.myGoals) && Array.isArray(workspace.submissions), 500, 'INCONSISTENT_DATA', 'Approval workspace is inconsistent');
      assert(workspace.myGoals.length + workspace.submissions.length <= 2000, 409, 'SIZE_LIMIT', 'Complete approval workspace exceeds the supported size');
      assert(new Set(workspace.myGoals.map(goal => goal.id)).size === workspace.myGoals.length
        && new Set(workspace.submissions.map(submission => submission.id)).size === workspace.submissions.length,
        500, 'INCONSISTENT_DATA', 'Duplicate approval workspace records');
      const myGoals = workspace.myGoals.map(goal => {
        assert(goal.ownerId === workspace.self.id, 500, 'INCONSISTENT_DATA', 'Personal ownership is inconsistent');
        return { id: goal.id, title: goal.title, planTitle: goal.planTitle, scope: goal.scope, status: goal.status,
          approval: goal.approval, version: goal.version, approvalRevision: goal.approvalRevision, planStatus: goal.planStatus,
          currentSubmissionId: goal.currentSubmissionId, canSubmit: goal.canSubmit === true, canActivate: goal.canActivate === true,
          canViewDetails: goal.canViewDetails === true, blocker: goal.blocker || null };
      });
      const submissions = workspace.submissions.map(submission => {
        assert(submission.ownerId === workspace.self.id || submission.approverId === workspace.self.id,
          500, 'INCONSISTENT_DATA', 'Submission assignment is inconsistent');
        const s = submission.snapshot;
        return { id: submission.id, goalId: submission.goalId, version: submission.version, approvalRevision: submission.approvalRevision,
          status: submission.status, submittedAt: submission.submittedAt, submittedByName: submission.submittedByName,
          approverName: submission.approverName, ownerId: submission.ownerId, submittedById: submission.submittedById,
          approverId: submission.approverId, decisionAt: submission.decisionAt || null, reason: submission.reason || null,
          snapshot: { title: s.title, description: s.description, planTitle: s.planTitle, scope: s.scope, ownerName: s.ownerName,
            alignmentLabel: s.alignmentLabel, aggregationMode: s.aggregationMode,
            ...(s.aggregationConfig ? { aggregationConfig: s.aggregationConfig, snapshotVersion: s.snapshotVersion } : s.configurationUnavailable ? { configurationUnavailable:true } : {}),
            keyResults: s.keyResults.map(key => ({ title: key.title, type: key.type, baseline: key.baseline, target: key.target,
              unit: key.unit, evidenceRequired: key.evidenceRequired })) },
          canDecide: submission.canDecide === true && submission.status === 'pending' && submission.approverId === workspace.self.id
            && submission.ownerId !== workspace.self.id && submission.submittedById !== workspace.self.id,
          canWithdraw: submission.canWithdraw === true && submission.status === 'pending' && submission.ownerId === workspace.self.id
            && submission.submittedById === workspace.self.id };
      });
      return { self: { id: workspace.self.id, name: workspace.self.name }, myGoals, submissions };
    },
    async mutate(actor, goalId, action, raw, submissionId) {
      auth(actor); goalId = identifier(goalId);
      const input = parse(action, raw);
      if (['decide', 'withdraw'].includes(action)) submissionId = identifier(submissionId);
      const query = { goalId, action, submissionId, input };
      await repository.withWriteContext(actor, query, async (context, commit) => commit(buildChange(context, query, newId, clock())));
      return { simulated: false };
    },
  };
}
module.exports = { createApprovalService };
