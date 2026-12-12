'use strict';

const {
    assert
  } = require('./history-domain'),
  same = (a, b) => a != null && b != null && String(a) === String(b);
const PUBLIC = ['goal_created', 'definition_changed', 'kr_created', 'kr_updated', 'aggregation_changed', 'progress_recalculated', 'goal_activated', 'goal_cancelled', 'plan_closed', 'plan_archived'];
async function prepare(base, goal, session) {
  const self = base.employeeId,
    owner = same(goal.ownerEmployeeId, self);
  const {
    Submission,
    Decision
  } = require('../models/approval-records');
  const subs = await Submission.find({
    goalId: goal._id,
    organizationId: goal.organizationId,
    planId: goal.planId
  }).session(session).lean();
  const ds = await Decision.find({
    goalId: goal._id,
    organizationId: goal.organizationId
  }).session(session).lean();
  const verifier = await require('./measurement-context').resolveVerifier(goal, base.organizationId, session);
  const managerEligible = verifier.eligible && same(verifier.id, self);
  const currentOwner = await require('./measurement-context').mappedPerson(goal.ownerEmployeeId, base.organizationId, session);
  const workflowManager = !!currentOwner && same(currentOwner.employee.managerId, self) && !owner;
  const allowedSources = [],
    allowedChecks = [];
  for (const s of subs) {
    const d = ds.find(x => same(x.submissionId, s._id));
    const allowed = owner || same(s.submittedByEmployeeId, self) && same(s.submittedByUserId, base.actor.user._id) || same(s.approverEmployeeId, self) && (d || workflowManager && same(goal.currentSubmissionId, s._id));
    if (allowed) {
      allowedSources.push({
        sourceKind: 'approval-submission',
        sourceId: String(s._id)
      });
      if (d) allowedSources.push({
        sourceKind: 'approval-decision',
        sourceId: String(d._id)
      });
    }
  }
  const checkIns = await require('../models/goalcheckin').find({
    goalId: goal._id,
    organizationId: goal.organizationId,
    planId: goal.planId
  }).select('_id ownerEmployeeId actorEmployeeId updatedBy status').session(session).lean();
  const verifications = await require('../models/verification-decision').VerificationDecision.find({
    goalId: goal._id,
    organizationId: goal.organizationId,
    planId: goal.planId
  }).select('_id checkInId verifierEmployeeId').session(session).lean();
  for (const r of checkIns) {
    const decisions = verifications.filter(d => same(d.checkInId, r._id));
    if (owner || same(r.actorEmployeeId, self) && same(r.updatedBy, base.actor.user._id) || r.status === 'pending' && managerEligible || decisions.some(d => same(d.verifierEmployeeId, self))) {
      allowedChecks.push(String(r._id));
      allowedSources.push({
        sourceKind: 'check-in',
        sourceId: String(r._id)
      }, ...decisions.map(d => ({
        sourceKind: 'verification-decision',
        sourceId: String(d._id)
      })));
    }
  }
  const completion = require('../models/completion-records');
  const requests = await completion.CompletionRequest.find({
    goalId: goal._id,
    organizationId: goal.organizationId,
    planId: goal.planId
  }).select('_id ownerEmployeeId requestedByEmployeeId requestedByUserId approverEmployeeId').session(session).lean();
  const decisions = await completion.CompletionDecision.find({
    goalId: goal._id,
    organizationId: goal.organizationId,
    planId: goal.planId
  }).select('requestId actorEmployeeId').session(session).lean();
  const allowedRequests = requests.filter(r => owner || same(r.requestedByEmployeeId, self) && same(r.requestedByUserId, base.actor.user._id) || same(r.approverEmployeeId, self) && (workflowManager && same(goal.currentCompletionRequestId, r._id) || decisions.some(d => same(d.requestId, r._id) && same(d.actorEmployeeId, self)))).map(r => String(r._id));
  return {
    owner,
    self,
    allowedSources,
    allowedChecks,
    allowedRequests,
    eventVisibilityFilter: {
      $or: [{
        type: {
          $in: PUBLIC
        }
      }, ...allowedSources, {
        sourceKind: 'completion-event',
        'provenance.requestId': {
          $in: allowedRequests
        }
      }]
    }
  };
}
function grants(c, e) {
  if (e.type === 'progress_recalculated') return {
    view: true,
    actor: false,
    reason: false,
    measurement: false,
    workflow: false,
    aggregation: false,
    progress: true,
    evidence: false,
    revisions: false
  };
  const privileged = c.policy.owner || same(e.actorEmployeeId, c.policy.self) && same(e.actorUserId, c.base.actor.user._id) || c.policy.allowedSources.some(x => x.sourceId === e.sourceId && x.sourceKind === e.sourceKind) || c.policy.allowedRequests.includes(e.provenance?.requestId);
  const aggregation = (e.contributorIds || []).every(id => c.visibleIds.has(String(id))) && e.origin !== 'legacy';
  return {
    view: true,
    actor: privileged,
    reason: privileged,
    measurement: privileged,
    workflow: privileged || PUBLIC.includes(e.type),
    aggregation,
    progress: true,
    evidence: privileged,
    revisions: privileged
  };
}
module.exports = {
  prepare,
  grants,
  PUBLIC
};
