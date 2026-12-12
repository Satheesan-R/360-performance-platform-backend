'use strict';

// This module never grants access. Callers authorize the requested Goal before
// loading the internal Plan graph, and hold the Plan write lock for mutations.
const mongoose = require('mongoose');
const {
  assert,
  same,
  validId,
  validDefinition,
  progress
} = require('./check-in.validation');
const engine = require('./aggregation-engine');
const history = require('./measurement-history');
const Goal = require('../models/goal'),
  Plan = require('../models/goalplan');
const KR = require('../models/keyresult'),
  CheckIn = require('../models/goalcheckin');
const records = require('../models/approval-records');
const {
  VerificationDecision
} = require('../models/verification-decision');
const unavailable = () => ({
  reported: null,
  verified: null,
  verificationIncomplete: true
});
function configuration(raw) {
  if (raw.aggregationConfig != null) {
    const c = raw.aggregationConfig.toObject?.() || raw.aggregationConfig;
    const result = {
      mode: c.mode,
      ownShareBps: c.ownShareBps,
      childShareBps: c.childShareBps,
      children: (c.children || []).map(x => ({
        goalId: String(x.goalId),
        weightBps: x.weightBps
      }))
    };
    engine.validateConfig(result);
    assert(result.mode === raw.aggregationMode, 409, 'INVALID_CONFIG', 'Aggregation metadata is inconsistent');
    return result;
  }
  assert(raw.aggregationMode === 'own_key_results', 409, 'MIGRATION_REQUIRED', 'Aggregation metadata requires review');
  return engine.ownConfig();
}
function ownProjection(goal, keyResults) {
  assert(Array.isArray(keyResults) && goal.historyComplete === true && goal.historyProvenanceValid === true, 409, 'HISTORY_UNAVAILABLE', 'Complete trusted history required');
  if (!keyResults.length) return unavailable();
  let reported = 0,
    verified = 0,
    incomplete = false;
  const ids = new Set();
  for (const k of keyResults) {
    assert(k.goalId === goal.id && k.organizationId === goal.organizationId && !ids.has(k.id) && validDefinition(k) && Array.isArray(k.history), 409, 'INVALID_DEFINITION', 'Invalid KR context');
    ids.add(k.id);
    const seq = new Set();
    for (const r of k.history) {
      assert(r.goalId === goal.id && r.krId === k.id && r.organizationId === goal.organizationId && r.goalVersion === goal.version && Number.isSafeInteger(r.sequence) && r.sequence > 0 && !seq.has(r.sequence) && ['pending', 'accepted', 'rejected'].includes(r.status), 409, 'INVALID_HISTORY', 'Invalid history');
      seq.add(r.sequence);
      progress(r.actual, k);
    }
    const p = history.effective(k);
    reported += p.reportedProgress;
    verified += p.verifiedProgress;
    incomplete ||= p.verificationIncomplete;
  }
  return {
    reported: reported / keyResults.length,
    verified: verified / keyResults.length,
    verificationIncomplete: incomplete
  };
}
async function bounded(query, maximum, message) {
  const rows = [],
    cursor = query.limit(maximum + 1).lean().cursor();
  let bytes = 0;
  try {
    for await (const row of cursor) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      assert(rows.length < maximum && bytes <= 8 * 1024 * 1024, 409, 'SIZE_LIMIT', message);
      rows.push(row);
    }
  } finally {
    await cursor.close();
  }
  return rows;
}
async function loadPlanGraph({
  planId,
  organizationId,
  session = null
}) {
  assert([planId, organizationId].every(validId), 409, 'INVALID_GRAPH', 'Trusted Plan context required');
  const plan = await Plan.findOne({
    _id: planId,
    organizationId
  }).session(session).lean();
  assert(plan, 409, 'INVALID_GRAPH', 'Plan unavailable');
  // Include records linked to this Plan even if their organization metadata is corrupt.
  const goalMeta = await Goal.find({ planId }).select('_id organizationId planId').limit(2001).session(session).lean();
  assert(goalMeta.length <= 2000,409,'SIZE_LIMIT','Complete Plan graph exceeds 2000 Goals');
  assert(goalMeta.every(g=>same(g.organizationId,organizationId)),409,'INVALID_GRAPH','Invalid Plan boundary');
  const rawGoals = await Goal.find({ planId,organizationId }).limit(2001).session(session).lean();
  assert(rawGoals.length===goalMeta.length,409,'INCOMPLETE_GRAPH','Complete Plan graph required');
  const ids = rawGoals.map(g => g._id);
  const meta = await KR.find({
    goalId: {
      $in: ids
    }
  }).select('_id goalId organizationId planId').limit(10001).session(session).lean();
  assert(meta.length <= 10000 && meta.every(k => same(k.organizationId, organizationId) && same(k.planId, planId)), 409, 'INVALID_GRAPH', 'Invalid Key Result boundary or size');
  const keys = await bounded(KR.find({
    goalId: {
      $in: ids
    },
    organizationId,
    planId
  }).session(session), 10000, 'Complete KR context exceeds limit');
  const keyIds = keys.map(k => k._id),
    keySet = new Set(keyIds.map(String)),
    goalSet = new Set(ids.map(String));
  const association = {
    $or: [{
      goalId: {
        $in: ids
      }
    }, {
      keyResultId: {
        $in: keyIds
      }
    }]
  };
  const hmeta = await CheckIn.find(association).select('_id goalId keyResultId organizationId planId').limit(10001).session(session).lean();
  const keyGoal = new Map(keys.map(k => [String(k._id), String(k.goalId)]));
  assert(hmeta.length <= 10000 && hmeta.every(r => same(r.organizationId, organizationId) && same(r.planId, planId) && goalSet.has(String(r.goalId)) && keySet.has(String(r.keyResultId)) && keyGoal.get(String(r.keyResultId)) === String(r.goalId)), 409, 'INVALID_HISTORY', 'Incomplete measurement associations');
  const rows = await bounded(CheckIn.find({
    organizationId,
    planId,
    goalId: {
      $in: ids
    }
  }).session(session), 10000, 'Complete measurement history exceeds limit');
  assert(rows.length === hmeta.length, 409, 'HISTORY_UNAVAILABLE', 'Incomplete measurement history');
  const rowIds = rows.map(r => r._id);
  const dmeta = await VerificationDecision.find({
    $or: [{
      goalId: {
        $in: ids
      }
    }, {
      checkInId: {
        $in: rowIds
      }
    }]
  }).select('_id goalId checkInId organizationId planId').limit(10001).session(session).lean();
  assert(dmeta.length <= 10000 && dmeta.every(d => same(d.organizationId, organizationId) && same(d.planId, planId) && goalSet.has(String(d.goalId))), 409, 'INVALID_HISTORY', 'Invalid decision boundary');
  const decisions = await bounded(VerificationDecision.find({
    organizationId,
    planId,
    goalId: {
      $in: ids
    }
  }).session(session), 10000, 'Complete decision history exceeds limit');
  assert(decisions.length === dmeta.length, 409, 'HISTORY_UNAVAILABLE', 'Incomplete decision history');
  const effective = rawGoals.filter(g => ['active', 'completed'].includes(g.status));
  assert(!effective.length || (await records.storageReady()), 503, 'APPROVAL_STORAGE_UNAVAILABLE', 'Approval storage requires initialization');
  assert(!decisions.length || (await require('../models/verification-decision').storageReady()), 503, 'VERIFICATION_STORAGE_UNAVAILABLE', 'Independent decision indexes required');
  const approvedIds = effective.map(g => g.approvedSubmissionId).filter(validId);
  const submissions = await bounded(records.Submission.find({
    _id: {
      $in: approvedIds
    },
    organizationId,
    planId
  }).session(session), 2000, 'Approval graph exceeds limit');
  const approvalDecisions = await bounded(records.Decision.find({
    submissionId: {
      $in: approvedIds
    },
    organizationId
  }).session(session), 2000, 'Approval decisions exceed limit');
  const activations = await bounded(records.Activation.find({
    submissionId: {
      $in: approvedIds
    },
    organizationId
  }).session(session), 2000, 'Activations exceed limit');
  const normalized = rows.map(history.normalizeRecord),
    goals = [];
  for (const raw of rawGoals) {
    const g = {
      id: String(raw._id),
      organizationId: String(raw.organizationId),
      planId: String(raw.planId),
      parentId: raw.parentGoalId == null ? null : String(raw.parentGoalId),
      scope: raw.level,
      status: raw.status,
      ownerId: String(raw.ownerEmployeeId),
      title: raw.title,
      description: raw.description || '',
      approval: raw.approval,
      aggregationMode: raw.aggregationMode,
      version: raw.version,
      approvalRevision: raw.approvalRevision,
      checkInRevision: raw.checkInRevision,
      completionRevision:raw.completionRevision,currentCompletionRequestId:raw.currentCompletionRequestId == null ? raw.currentCompletionRequestId : String(raw.currentCompletionRequestId),
      confirmedCompletionId:raw.confirmedCompletionId == null ? raw.confirmedCompletionId : String(raw.confirmedCompletionId),completedAt:raw.completedAt,
      currentSubmissionId: raw.currentSubmissionId,
      approvedSubmissionId: raw.approvedSubmissionId,
      approvedVersion: raw.approvedVersion,
      configuration: configuration(raw),
      raw,
      currentProgress: unavailable(),
      ownProgress: unavailable(),
      keyResults: []
    };
    g.keyResults = keys.filter(k => same(k.goalId, raw._id)).map(k => ({
      id: String(k._id),
      goalId: g.id,
      organizationId: g.organizationId,
      planId: g.planId,
      title: k.title,
      type: k.type,
      baseline: k.startValue,
      target: k.targetValue,
      unit: k.unit,
      evidenceRequired: k.evidenceRequired,
      currentValue: k.currentValue,
      checkInCount: k.checkInCount,
      history: normalized.filter(r => r.krId === String(k._id))
    }));
    g.ownKRCount = g.keyResults.length;
    const c = {
      organizationId: g.organizationId,
      goal: g,
      definitionComplete: true,
      keyResults: g.keyResults,
      historyCount: normalized.filter(r => r.goalId === g.id).length,
      verificationDecisions: decisions.filter(d => same(d.goalId, g.id))
    };
    // Empty, own-only new drafts are valid before KR definition. No orphan records.
    if (!g.keyResults.length && g.status === 'draft') {
      assert(c.historyCount === 0 && c.verificationDecisions.length === 0 && g.checkInRevision === 0, 409, 'HISTORY_UNAVAILABLE', 'Draft history is inconsistent');
    } else history.validateHistory(c);
    g.verificationDecisions=c.verificationDecisions;
    g.historyComplete = true;
    g.historyProvenanceValid = true;
    g.ownProgress = ownProjection(g, g.keyResults);
    if (g.status === 'active' || g.status === 'completed') {
      assert(require('./key-result.validation').supportedGoal(raw), 409, 'MIGRATION_REQUIRED', 'Goal definition requires review');
      const submission = submissions.find(s => same(s._id, raw.approvedSubmissionId) && same(s.goalId, raw._id));
      const matches = approvalDecisions.filter(d => same(d.submissionId, raw.approvedSubmissionId) && same(d.goalId, raw._id));
      const events = activations.filter(a => same(a.submissionId, raw.approvedSubmissionId) && same(a.goalId, raw._id) && a.version === g.version);
      const decision = matches.length === 1 ? matches[0] : null,
        activation = events.length === 1 ? events[0] : null;
      assert(g.approval === 'approved' && g.approvedVersion === g.version && g.currentSubmissionId === null && require('./check-in.policy').approvedActivation({
        organizationId: g.organizationId,
        goal: g,
        keyResults: g.keyResults,
        submission,
        decision,
        activation
      }), 409, 'NOT_APPROVED', 'Exact independently approved graph required');
      g.approvalValid=true;g.approvedHash=submission.contentHash;
      if (g.status === 'completed') {
        const p = {
          reported: raw.reportedProgress ?? null,
          verified: raw.verifiedProgress ?? null,
          verificationIncomplete: typeof raw.verificationIncomplete === 'boolean' ? raw.verificationIncomplete : g.ownProgress.verificationIncomplete
        };
        engine.validateProjection(p);
        assert(p.reported !== null && p.verified !== null && (raw.verificationIncomplete !== undefined || g.configuration.mode === 'own_key_results' && raw.verificationStatus && p.reported === g.ownProgress.reported && p.verified === g.ownProgress.verified), 409, 'PROGRESS_UNAVAILABLE', 'Completed projection requires trusted frozen provenance');
        g.currentProgress = p;
      }
    }
    goals.push(g);
  }
  const context = {
    complete: true,
    organizationId: String(organizationId),
    planId: String(planId),
    planStatus: plan.status,
    goals
  };
  engine.graphContext(context);
  validateFrozenAndStatus(context);
  return context;
}
function validateFrozenAndStatus(context) {
  const map = new Map(context.goals.map(g => [g.id, g])),
    memo = new Map();
  function visit(g) {
    if (memo.has(g.id)) return memo.get(g.id);
    const children = new Map(g.configuration.children.map(x => [x.goalId, visit(map.get(x.goalId))]));
    const ownStatus = g.keyResults.length ? history.projections(g.keyResults).verificationStatus : 'unverified';
    const statuses = [...(g.configuration.ownShareBps ? [ownStatus] : []), ...g.configuration.children.map(x => map.get(x.goalId).effectiveVerificationStatus)];
    g.effectiveVerificationStatus = g.status === 'cancelled' || statuses.every(x => x === 'unverified') ? 'unverified' : statuses.every(x => x === 'verified') ? 'verified' : 'partially_verified';
    const p = g.status === 'cancelled' ? {
      reported: 0,
      verified: 0,
      verificationIncomplete: true
    } : g.status === 'draft' ? unavailable() : engine.combine(g.configuration, g.ownProgress, children);
    if (g.status === 'completed') assert(p.reported === g.currentProgress.reported && p.verified === g.currentProgress.verified && p.verificationIncomplete === g.currentProgress.verificationIncomplete, 409, 'FROZEN_CONTRIBUTOR', 'Completed projection would change or lacks frozen provenance');
    memo.set(g.id, p);
    return p;
  }
  for (const g of context.goals) visit(g);
}
function effectiveGraph(context) {
  const map = new Map(context.goals.map(g => [g.id, g])),
    memo = new Map(),
    visiting = new Set();
  function visit(g) {
    if (memo.has(g.id)) return memo.get(g.id);
    assert(!visiting.has(g.id), 409, 'INVALID_GRAPH', 'Circular contribution');
    visiting.add(g.id);
    let p;
    if (g.status === 'cancelled') p = {
      reported: 0,
      verified: 0,
      verificationIncomplete: true
    };else if (g.status === 'completed') p = g.currentProgress;else if (g.status === 'draft') p = {
      reported: 0,
      verified: null,
      verificationIncomplete: true
    };else p = engine.combine(g.configuration, g.ownProgress, new Map(g.configuration.children.map(x => [x.goalId, visit(map.get(x.goalId))])));
    visiting.delete(g.id);
    memo.set(g.id, p);
    return p;
  }
  for (const g of context.goals) g.currentProgress = visit(g);
  return context;
}
async function recalculateAfterMutation({
  context,
  changedIds,
  session,
  Goal: Model = Goal
}) {
  assert(session?.inTransaction?.() === true, 503, 'WRITE_CONTEXT_UNAVAILABLE', 'Guarded active transaction required');
  const staged = await loadPlanGraph({
    planId: context.planId || context.goal.planId,
    organizationId: context.organizationId,
    session
  });
  const updates = engine.calculateAffected(staged, changedIds);
  for (const u of updates) {
    const g = staged.goals.find(g => g.id === u.id),
      p = u.progress;
    const status = g.effectiveVerificationStatus;
    const result = await Model.updateOne({
      _id: g.id,
      organizationId: g.organizationId,
      planId: g.planId,
      status: 'active',
      version: g.version,
      approvalRevision: g.approvalRevision,
      checkInRevision: g.checkInRevision
    }, {
      $set: {
        reportedProgress: p.reported,
        verifiedProgress: p.verified,
        verificationIncomplete: p.verificationIncomplete,
        verificationStatus: status
      }
    }, {
      session,
      runValidators: true
    });
    assert(result.matchedCount === 1, 409, 'STALE_GRAPH', 'Goal graph changed');
  }
  return updates;
}
module.exports = {
  configuration,
  ownProjection,
  loadPlanGraph,
  effectiveGraph,
  recalculateAfterMutation,
  unavailable
};
