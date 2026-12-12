'use strict';

const mongoose = require('mongoose'),
  crypto = require('node:crypto');
const {
  assert,
  same,
  validId,
  identifier,
  integer
} = require('./check-in.validation');
const integration = require('./progress-integration');
const {
  evaluateCompletion
} = require('./completion-engine');
const {
  payloadHash
} = require('./measurement-history');
const {
  view,
  visible,
  membership,
  name
} = require('./create-objective.policy');
const readAccess = require('./readaccess');
const {
  mappedPerson
} = require('./measurement-context');
const records = require('../models/completion-records');
const approvalRecords = require('../models/approval-records');
const models = {
  Goal: require('../models/goal'),
  GoalPlan: require('../models/goalplan'),
  KeyResult: require('../models/keyresult'),
  Organization: require('../../organization/models/organization'),
  User: require('../../auth/models/usermodel'),
  Employee: require('../../auth/models/employee'),
  Department: require('../../organization/models/department'),
  Team: require('../../organization/models/team')
};
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const iso = x => x instanceof Date && Number.isFinite(x.getTime());
function metadataReady(g) {
  return integer(g.completionRevision) && Object.hasOwn(g, 'currentCompletionRequestId') && Object.hasOwn(g, 'confirmedCompletionId') && Object.hasOwn(g, 'completedAt') && (g.currentCompletionRequestId === null || validId(g.currentCompletionRequestId)) && (g.confirmedCompletionId === null || validId(g.confirmedCompletionId)) && (g.status === 'completed' ? validId(g.confirmedCompletionId) && iso(g.completedAt) && g.currentCompletionRequestId === null : g.confirmedCompletionId === null && g.completedAt === null);
}
async function bounded(query, limit = 10000) {
  const rows = [],
    cursor = query.limit(limit + 1).lean().cursor();
  let bytes = 0;
  try {
    for await (const row of cursor) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      assert(rows.length < limit && bytes <= 8 * 1024 * 1024, 409, 'SIZE_LIMIT', 'Complete completion history exceeds the supported limit');
      rows.push(row);
    }
  } finally {
    await cursor.close();
  }
  return rows;
}
async function loadHistory(organizationId, planId, goalIds, session) {
  const scope = {
      organizationId,
      planId
    },
    ids = goalIds.map(x => new mongoose.Types.ObjectId(String(x)));
  const meta = await records.CompletionRequest.find({
    goalId: {
      $in: ids
    }
  }).select('_id organizationId planId goalId').limit(10001).session(session).lean();
  assert(meta.length <= 10000 && meta.every(r => same(r.organizationId, organizationId) && same(r.planId, planId)), 409, 'INVALID_COMPLETION_HISTORY', 'Invalid completion request boundary');
  const requests = await bounded(records.CompletionRequest.find({
    ...scope,
    goalId: {
      $in: ids
    }
  }).session(session));
  const requestIds = requests.map(r => r._id),
    requestMap = new Map(requests.map(r => [String(r._id), r]));
  assert(requests.length === meta.length, 409, 'INVALID_COMPLETION_HISTORY', 'Incomplete completion requests');
  const histories = {
    requests
  };
  for (const [key, Model] of [['decisions', records.CompletionDecision], ['events', records.CompletionEvent]]) {
    const meta = await Model.find({
      $or: [{
        goalId: {
          $in: ids
        }
      }, {
        requestId: {
          $in: requestIds
        }
      }]
    }).select('_id organizationId planId goalId requestId').limit(10001).session(session).lean();
    assert(meta.length <= 10000 && meta.every(r => same(r.organizationId, organizationId) && same(r.planId, planId) && same(requestMap.get(String(r.requestId))?.goalId, r.goalId)), 409, 'INVALID_COMPLETION_HISTORY', 'Invalid completion record boundary');
    histories[key] = await bounded(Model.find({
      ...scope,
      goalId: {
        $in: ids
      }
    }).session(session));
    assert(histories[key].length === meta.length, 409, 'INVALID_COMPLETION_HISTORY', 'Incomplete completion history');
  }
  assert(new Set(histories.decisions.map(d => String(d.requestId))).size === histories.decisions.length, 409, 'INVALID_COMPLETION_HISTORY', 'Duplicate completion decisions');
  return histories;
}
function requestIntegrity(r, h) {
  if (!r || ![r._id, r.goalId, r.planId, r.organizationId, r.ownerEmployeeId, r.ownerUserId, r.requestedByEmployeeId, r.requestedByUserId, r.approverEmployeeId, r.approverUserId].every(validId) || !same(r.ownerEmployeeId, r.requestedByEmployeeId) || same(r.approverEmployeeId, r.ownerEmployeeId) || same(r.approverUserId, r.requestedByUserId) || !iso(r.requestedAt) || !integer(r.completionRevision) || r.completionRevision < 1 || !Array.isArray(r.snapshot) || !r.snapshot.length || hash(r.snapshot) !== r.fingerprint) return false;
  const root = r.snapshot.find(x => x.id === String(r.goalId) && x.configuration);
  if (!root || root.status !== 'active' || root.ownerId !== String(r.ownerEmployeeId) || root.version !== r.goalVersion || root.approvalRevision !== r.approvalRevision || root.checkInRevision !== r.checkInRevision || root.completionRevision !== r.completionRevision - 1) return false;
  const events = h.events.filter(e => same(e.requestId, r._id) && e.type === 'completion_requested');
  return events.length === 1 && eventMatches(events[0], r, {
    actorEmployeeId: r.requestedByEmployeeId,
    actorUserId: r.requestedByUserId,
    completionRevision: r.completionRevision,
    currentVersion: r.goalVersion,
    approvalRevision: r.approvalRevision,
    checkInRevision: r.checkInRevision,
    reason: r.reason,
    at: r.requestedAt
  });
}
function eventMatches(e, r, d) {
  return same(e.goalId, r.goalId) && same(e.planId, r.planId) && same(e.organizationId, r.organizationId) && same(e.actorEmployeeId, d.actorEmployeeId) && same(e.actorUserId, d.actorUserId) && e.goalVersion === r.goalVersion && e.currentVersion === d.currentVersion && e.approvalRevision === d.approvalRevision && e.checkInRevision === d.checkInRevision && e.completionRevision === d.completionRevision && e.reason === d.reason && iso(e.createdAt) && e.createdAt.getTime() === d.at.getTime();
}
function terminalIntegrity(r, d, h) {
  if (!requestIntegrity(r, h) || !d || !['confirmed', 'rejected'].includes(d.decision) || !same(d.goalId, r.goalId) || !same(d.planId, r.planId) || !same(d.organizationId, r.organizationId) || !same(d.actorEmployeeId, r.approverEmployeeId) || same(d.actorEmployeeId, r.ownerEmployeeId) || same(d.actorEmployeeId, r.requestedByEmployeeId) || !validId(d.actorUserId) || same(d.actorUserId, r.requestedByUserId) || same(d.actorUserId, r.ownerUserId) || d.goalVersion !== r.goalVersion || !integer(d.currentVersion) || d.currentVersion < r.goalVersion || !integer(d.approvalRevision) || !integer(d.checkInRevision) || d.decision === 'confirmed' && (d.currentVersion !== r.goalVersion || d.approvalRevision !== r.approvalRevision || d.checkInRevision !== r.checkInRevision) || d.completionRevision !== r.completionRevision + 1 || !iso(d.decidedAt) || d.decidedAt < r.requestedAt || d.decision === 'rejected' && !d.reason?.trim()) return false;
  const events = h.events.filter(e => same(e.requestId, r._id) && e.type !== 'completion_requested');
  return events.length === 1 && events[0].type === 'completion_' + d.decision && eventMatches(events[0], r, {
    ...d,
    at: d.decidedAt
  });
}
function workflowConsistent(g, h) {
  const req = h.requests.filter(r => same(r.goalId, g.id)),
    dec = h.decisions.filter(d => same(d.goalId, g.id)),
    events = h.events.filter(e => same(e.goalId, g.id));
  if (!metadataReady(g) || g.completionRevision !== req.length + dec.length || events.length !== g.completionRevision || req.some(r => !requestIntegrity(r, h)) || dec.some(d => !terminalIntegrity(req.find(r => same(r._id, d.requestId)), d, h))) return false;
  const revisions = events.map(e => e.completionRevision).sort((a, b) => a - b);
  if (revisions.some((v, i) => v !== i + 1)) return false;
  const pending = req.filter(r => !dec.some(d => same(d.requestId, r._id)));
  if (pending.length > 1 || pending.length === 0 && g.currentCompletionRequestId !== null || pending.length === 1 && !same(pending[0]._id, g.currentCompletionRequestId)) return false;
  return g.status !== 'completed' || dec.some(d => d.decision === 'confirmed' && same(d.requestId, g.confirmedCompletionId) && d.completionRevision === g.completionRevision);
}
function mapRequest(r) {
  return r && {
    id: String(r._id),
    goalId: String(r.goalId),
    organizationId: String(r.organizationId),
    ownerId: String(r.ownerEmployeeId),
    requestedById: String(r.requestedByEmployeeId),
    approverId: String(r.approverEmployeeId),
    goalVersion: r.goalVersion,
    approvalRevision: r.approvalRevision,
    checkInRevision: r.checkInRevision,
    completionRevision: r.completionRevision,
    snapshot: r.snapshot,
    fingerprint: r.fingerprint,
    reason: r.reason,
    requestedAt: r.requestedAt,
    raw: r
  };
}
async function enrichGraph(graph, base, reviewRequestId, session, now) {
  const ctx = view({
      ...base.snapshot,
      Goal: graph.goals.map(g => g.raw)
    }),
    history = await loadHistory(graph.organizationId, graph.planId, graph.goals.map(g => g.id), session);
  const unresolved = history.requests.filter(r => !history.decisions.some(d => same(d.requestId, r._id)));
  const pendingApproval = await approvalRecords.Submission.aggregate([{
    $match: {
      organizationId: new mongoose.Types.ObjectId(graph.organizationId),
      planId: new mongoose.Types.ObjectId(graph.planId)
    }
  }, {
    $lookup: {
      from: approvalRecords.Decision.collection.name,
      let: {
        id: '$_id',
        goal: '$goalId'
      },
      pipeline: [{
        $match: {
          organizationId: new mongoose.Types.ObjectId(graph.organizationId),
          $expr: {
            $and: [{
              $eq: ['$submissionId', '$$id']
            }, {
              $eq: ['$goalId', '$$goal']
            }]
          }
        }
      }, {
        $project: {
          _id: 1
        }
      }],
      as: 'terminal'
    }
  }, {
    $match: {
      terminal: {
        $size: 0
      }
    }
  }, {
    $project: {
      goalId: 1
    }
  }, {
    $limit: 2001
  }]).session(session);
  assert(pendingApproval.length <= 2000, 409, 'SIZE_LIMIT', 'Complete pending workflow exceeds supported limit');
  for (const g of graph.goals) {
    const owner = ctx.get('Employee', g.ownerId);
    g.membershipValid = !!membership(ctx, owner, g.scope, g.raw);
    g.definitionValid = g.membershipValid && typeof g.title === 'string' && !!g.title.trim() && g.title.length <= 160 && typeof g.description === 'string' && g.description.length <= 2000;
    g.pendingWorkClear = g.currentSubmissionId === null && !pendingApproval.some(r => same(r.goalId, g.id)) && !unresolved.some(r => same(r.goalId, g.id) && !same(r._id, reviewRequestId));
    g.completionProofValid = false;
    for (const k of g.keyResults) for (const r of k.history) {
      const d = g.verificationDecisions.find(d => same(d.checkInId, r.id));
      r.decisionId = d ? String(d._id) : null;
      r.payloadHash = d?.payloadHash ?? null;
      r.decisionValid = r.status === 'accepted' && d?.decision === 'accepted' && d.payloadHash === payloadHash(r) && iso(d.decidedAt) && d.decidedAt <= now;
    }
  }
  const map = new Map(graph.goals.map(g => [g.id, g])),
    memo = new Map(),
    visiting = new Set();
  function verify(g) {
    if (memo.has(g.id)) return memo.get(g.id);
    if (visiting.has(g.id)) return false;
    visiting.add(g.id);
    for (const x of g.configuration.children) if (map.get(x.goalId)?.status === 'completed') verify(map.get(x.goalId));
    let valid = false;
    if (g.status === 'completed' && workflowConsistent(g, history)) {
      const r = history.requests.find(r => same(r._id, g.confirmedCompletionId)),
        d = r && history.decisions.find(d => same(d.requestId, r._id));
      if (r && d?.decision === 'confirmed' && terminalIntegrity(r, d, history) && r.goalVersion === g.version && r.approvalRevision === g.approvalRevision && r.checkInRevision === g.checkInRevision && r.completionRevision + 1 === g.completionRevision && g.completedAt.getTime() === d.decidedAt.getTime() && d.decidedAt <= now) {
        const normalized = {
          ...g,
          status: 'active',
          completionRevision: r.completionRevision - 1,
          confirmedCompletionId: null
        };
        const e = evaluateCompletion({
          ...graph,
          goals: graph.goals.map(x => x.id === g.id ? normalized : x)
        }, g.id);
        valid = e.eligible && e.fingerprint === r.fingerprint;
      }
    }
    g.completionProofValid = valid;
    memo.set(g.id, valid);
    visiting.delete(g.id);
    return valid;
  }
  for (const g of graph.goals) if (g.status === 'completed') verify(g);
  return {
    graph,
    history,
    unresolved,
    ctx
  };
}
function evaluate(c) {
  if (!c.graph) return {
    eligible: false,
    checks: [{
      kind: 'context',
      ok: false,
      detail: 'Complete verified context unavailable'
    }],
    proof: [],
    fingerprint: null
  };
  return evaluateCompletion(c.graph, c.goal.id);
}
function matchesCurrentProof(c, r = c.request) {
  if (!r) return false;
  if (c.goal.status === 'completed' && same(c.goal.confirmedCompletionId, r.id)) return c.graph?.goals.find(g => g.id === c.goal.id)?.completionProofValid === true;
  try {
    const e = evaluate(c);
    const proof = e.proof.map(x => x.id === c.goal.id && x.configuration ? {
      ...x,
      completionRevision: r.completionRevision - 1
    } : x);
    return e.eligible && r.goalVersion === c.goal.version && r.approvalRevision === c.goal.approvalRevision && r.checkInRevision === c.goal.checkInRevision && r.completionRevision === c.goal.completionRevision && hash(proof) === r.fingerprint;
  } catch (e) {
    if (!e.statusCode) throw e;
    return false;
  }
}
async function reviewSnapshot(c, r) {
  const root = r.snapshot.find(x => x.id === r.goalId && x.configuration),
    measurements = [];
  let restricted = !c.graph || !c.requestTrusted;
  for (const leaf of r.snapshot.filter(x => x.krId)) {
    const g = c.graph?.goals.find(g => g.id === leaf.goalId),
      k = g?.keyResults.find(k => k.id === leaf.krId),
      record = k?.history.find(h => h.id === leaf.measurementId);
    const d = g?.verificationDecisions.find(d => same(d._id, leaf.decisionId));
    const authorized = g && visible(c.policyContext, g.raw) && record && d && (same(c.employeeId, g.ownerId) || same(record.actorId, c.employeeId) && same(record.actorUserId, c.actor.user._id) || same(d.verifierEmployeeId, c.employeeId));
    if (!authorized) {
      restricted = true;
      continue;
    }
    measurements.push({
      label: leaf.title,
      type: leaf.type,
      actual: leaf.actual,
      target: leaf.target,
      unit: leaf.unit,
      sequence: leaf.sequence,
      accepted: true,
      evidenceLinks: [...record.evidenceLinks]
    });
  }
  return {
    version: r.goalVersion,
    aggregationMode: root?.configuration.mode ?? 'own_key_results',
    checks: [{
      id: 'submitted-proof',
      label: 'Verified completion proof',
      ok: c.requestTrusted,
      detail: c.requestTrusted ? 'Proof saved with request' : 'Proof unavailable'
    }],
    measurements,
    restricted
  };
}
function safeChecks(c, e) {
  return e.checks.map((x, i) => ({
    id: 'check-' + i,
    label: x.kind === 'kr' ? 'Verified KR target' : x.kind || 'Completion context',
    ok: x.ok,
    detail: x.goalId && x.goalId !== c.goal.id && !visible(c.policyContext, c.graph.goals.find(g => g.id === x.goalId)?.raw || {}) ? 'Contributor evidence unavailable' : x.detail
  }));
}
function createTrustedLoaders({
  clock = () => new Date()
} = {}) {
  const approval = require('./approval.repository').createTrustedLoaders();
  async function loadAuthorizedContext(actor, query, session, base = null, cache = null) {
    identifier(query.goalId);
    if (query.requestId) identifier(query.requestId);
    base ||= await approval.baseContext(actor, session);
    const allowed = (await approval.fetchGoals(base, {
      _id: new mongoose.Types.ObjectId(query.goalId)
    }, session, 1))[0];
    assert(allowed, 404, 'UNAVAILABLE', 'Goal unavailable');
    const raw = await models.Goal.findOne({
      _id: allowed._id,
      organizationId: base.organizationId,
      planId: allowed.planId
    }).session(session).lean();
    const plan = base.rawPlans.find(p => same(p._id, raw.planId));
    assert(plan, 404, 'UNAVAILABLE', 'Goal unavailable');
    const policyContext = view({
      ...base.snapshot,
      Goal: [raw]
    });
    assert(visible(policyContext, raw), 404, 'UNAVAILABLE', 'Goal unavailable');
    const owner = await mappedPerson(raw.ownerEmployeeId, base.organizationId, session);
    let approver = null;
    if (owner && validId(owner.employee.managerId) && !same(owner.employee.managerId, owner.employee._id)) {
      const superior = await mappedPerson(owner.employee.managerId, base.organizationId, session);
      if (superior && !same(superior.user._id, owner.user._id)) {
        const reviewer = view({
          ...base.snapshot,
          userId: superior.user._id,
          Goal: [raw]
        });
        if (visible(reviewer, raw)) approver = {
          id: String(superior.employee._id),
          userId: String(superior.user._id),
          organizationId: base.organizationId,
          name: name(superior.employee),
          eligible: true
        };
        for (const [key, d] of reviewer.dependencies) policyContext.dependencies.set(key, d);
      }
    }
    policyContext.get('GoalPlan', plan._id);
    policyContext.get('Goal', raw._id);
    policyContext.get('Employee', raw.ownerEmployeeId);
    if (owner) policyContext.get('User', owner.user._id);
    if (approver) {
      policyContext.get('Employee', approver.id);
      policyContext.get('User', approver.userId);
    }
    const goal = {
      id: String(raw._id),
      organizationId: String(raw.organizationId),
      planId: String(raw.planId),
      ownerId: String(raw.ownerEmployeeId),
      title: raw.title,
      status: raw.status,
      version: raw.version,
      approvalRevision: raw.approvalRevision,
      checkInRevision: raw.checkInRevision,
      completionRevision: raw.completionRevision,
      ...(Object.hasOwn(raw, 'currentCompletionRequestId') ? {
        currentCompletionRequestId: raw.currentCompletionRequestId === null ? null : String(raw.currentCompletionRequestId)
      } : {}),
      ...(Object.hasOwn(raw, 'confirmedCompletionId') ? {
        confirmedCompletionId: raw.confirmedCompletionId === null ? null : String(raw.confirmedCompletionId)
      } : {}),
      ...(Object.hasOwn(raw, 'completedAt') ? {
        completedAt: raw.completedAt
      } : {}),
      reportedProgress: raw.reportedProgress ?? null,
      verifiedProgress: raw.verifiedProgress ?? null
    };
    let enriched = null,
      graph = null,
      graphError = null;
    const now = clock();
    assert(iso(now), 503, 'CLOCK_UNAVAILABLE', 'Trusted server time required');
    try {
      const key = String(raw.planId) + ':' + (query.requestId || '');
      if (cache?.has(key)) enriched = cache.get(key);else {
        graph = integration.effectiveGraph(await integration.loadPlanGraph({
          planId: raw.planId,
          organizationId: base.organizationId,
          session
        }));
        enriched = await enrichGraph(graph, base, query.requestId, session, now);
        cache?.set(key, enriched);
      }
      graph = enriched.graph;
    } catch (e) {
      if (!e.statusCode) throw e;
      graphError = e.code;
    }
    const history = enriched?.history || (await loadHistory(base.organizationId, raw.planId, [goal.id], session));
    const original = query.requestId ? history.requests.find(r => same(r._id, query.requestId)) : history.requests.find(r => same(r._id, raw.currentCompletionRequestId));
    if (query.requestId) assert(original && same(original.goalId, raw._id), 404, 'UNAVAILABLE', 'Completion request unavailable');
    const request = mapRequest(original),
      terminal = original && history.decisions.find(d => same(d.requestId, original._id));
    const pending = history.requests.filter(r => same(r.goalId, goal.id) && !history.decisions.some(d => same(d.requestId, r._id)));
    const c = {
      ...base,
      goal,
      rawGoal: raw,
      plan: {
        id: String(plan._id),
        organizationId: base.organizationId,
        title: plan.name,
        status: plan.status
      },
      visible: true,
      owner,
      approver,
      actorUserId: String(base.actor.user._id),
      ownerName: owner ? name(owner.employee) : '',
      now,
      graph,
      graphError,
      policyContext: enriched?.ctx || policyContext,
      history,
      request,
      terminal,
      metadataReady: workflowConsistent(goal, history),
      storageReady: await records.storageReady(),
      canRequest: !!owner && same(base.employeeId, raw.ownerEmployeeId) && !!membership(policyContext, owner.employee, raw.level, raw),
      pendingRequestAbsent: pending.length === 0 && goal.currentCompletionRequestId === null,
      terminalDecisionAbsent: !!original && !terminal && pending.length === 1 && same(pending[0]._id, goal.currentCompletionRequestId),
      requestTrusted: requestIntegrity(original, history)
    };
    c.canDecide = !!request && !!approver && same(approver.id, base.employeeId) && same(request.approverId, base.employeeId) && !same(request.ownerId, base.employeeId) && !same(request.requestedById, base.employeeId) && !same(base.actor.user._id, original.requestedByUserId) && !same(base.actor.user._id, original.ownerUserId);
    c.review = request ? await reviewSnapshot(c, request) : null;
    c.canConfirm = c.canDecide && !c.review.restricted;
    const deps = new Map([...policyContext.dependencies.values(), ...(enriched ? [...enriched.ctx.dependencies.values()] : [])].map(d => [d.model + ':' + d.id, d]));
    for (const g of graph?.goals || []) for (const k of g.keyResults) deps.set('KeyResult:' + k.id, {
      model: 'KeyResult',
      id: k.id
    });
    c.dependencies = [...deps.values()];
    return c;
  }
  async function loadAuthorizedWorkspace(actor) {
    return require('./alignment.repository').withReadContext(async session => {
      const base = await approval.baseContext(actor, session),
        self = new mongoose.Types.ObjectId(base.employeeId),
        cache = new Map();
      const owned = await approval.fetchGoals(base, {
        ownerEmployeeId: self
      }, session);
      assert(owned.length <= 2000, 409, 'SIZE_LIMIT', 'Complete completion workspace exceeds supported limit');
      const stages = readAccess.authorizedGoalStages(base.actor, {
        $in: base.rawPlans.map(p => p._id)
      });
      const requests = await records.CompletionRequest.aggregate([{
        $match: {
          organizationId: new mongoose.Types.ObjectId(base.organizationId),
          $or: [{
            ownerEmployeeId: self
          }, {
            approverEmployeeId: self
          }]
        }
      }, {
        $lookup: {
          from: models.Goal.collection.name,
          let: {
            id: '$goalId'
          },
          pipeline: [...stages, {
            $match: {
              $expr: {
                $eq: ['$_id', '$$id']
              }
            }
          }, {
            $project: {
              _id: 1
            }
          }],
          as: 'goal'
        }
      }, {
        $unwind: '$goal'
      }, {
        $sort: {
          requestedAt: 1,
          _id: 1
        }
      }, {
        $limit: 2001
      }, {
        $project: {
          _id: 1,
          goalId: 1
        }
      }]).session(session);
      assert(owned.length + requests.length <= 2000, 409, 'SIZE_LIMIT', 'Complete completion workspace exceeds supported limit');
      const goals = [],
        rows = [];
      for (const raw of owned) {
        const c = await loadAuthorizedContext(actor, {
          goalId: String(raw._id)
        }, session, base, cache);
        let e;
        try {
          e = evaluate(c);
        } catch (err) {
          if (!err.statusCode) throw err;
          e = {
            eligible: false,
            checks: [{
              kind: 'context',
              ok: false,
              detail: 'Completion proof unavailable'
            }]
          };
        }
        const eligible = e.eligible && c.metadataReady && c.plan.status === 'active' && c.goal.status === 'active' && c.approver?.eligible === true;
        goals.push({
          id: c.goal.id,
          title: c.goal.title,
          planId: c.plan.id,
          planTitle: c.plan.title,
          ownerId: c.goal.ownerId,
          ownerName: c.ownerName,
          status: c.goal.status,
          reportedProgress: c.graph?.goals.find(g => g.id === c.goal.id)?.currentProgress.reported ?? null,
          verifiedProgress: c.graph?.goals.find(g => g.id === c.goal.id)?.currentProgress.verified ?? null,
          version: c.goal.version ?? null,
          approvalRevision: c.goal.approvalRevision ?? null,
          checkInRevision: c.goal.checkInRevision ?? null,
          completionRevision: c.goal.completionRevision ?? null,
          canRequest: !!(eligible && c.canRequest && c.pendingRequestAbsent && c.storageReady),
          eligible: !!eligible,
          checks: safeChecks(c, e),
          currentRequestId: c.metadataReady ? c.goal.currentCompletionRequestId : null
        });
      }
      for (const row of requests) {
        const c = await loadAuthorizedContext(actor, {
            goalId: String(row.goalId),
            requestId: String(row._id)
          }, session, base, cache),
          r = c.request,
          d = c.terminal;
        const owner = same(c.employeeId, r.ownerId),
          assigned = c.canDecide;
        if (!owner && !d && !assigned) continue;
        if (d && !terminalIntegrity(r.raw, d, c.history)) continue;
        rows.push({
          id: r.id,
          goalId: r.goalId,
          title: r.raw.goalTitle,
          planId: String(r.raw.planId),
          planTitle: r.raw.planTitle,
          ownerId: r.ownerId,
          ownerName: r.raw.ownerName,
          requestedById: r.requestedById,
          approverId: r.approverId,
          approverName: r.raw.approverName,
          requestedAt: r.requestedAt.toISOString(),
          status: d?.decision || 'pending',
          reason: r.reason,
          decisionReason: d?.reason ?? null,
          decidedAt: d?.decidedAt.toISOString() ?? null,
          snapshot: c.review,
          canDecide: !!(!d && assigned && c.terminalDecisionAbsent && c.plan.status === 'active' && c.goal.status === 'active' && c.metadataReady && c.requestTrusted && c.storageReady),
          canConfirm: !!(!d && c.canConfirm && c.terminalDecisionAbsent && c.plan.status === 'active' && c.goal.status === 'active' && c.metadataReady && c.requestTrusted && c.storageReady && matchesCurrentProof(c)),
          current: {
            version: c.goal.version,
            approvalRevision: c.goal.approvalRevision,
            checkInRevision: c.goal.checkInRevision,
            completionRevision: c.goal.completionRevision
          },
          stale: !matchesCurrentProof(c)
        });
      }
      const result = {
        self: {
          id: base.employeeId,
          name: base.employeeName
        },
        plans: base.plans.map(p => ({
          id: p.id,
          title: p.title
        })),
        goals,
        requests: rows,
        complete: true
      };
      assert(Buffer.byteLength(JSON.stringify(result)) <= 8 * 1024 * 1024, 409, 'SIZE_LIMIT', 'Complete completion workspace exceeds response limit');
      return result;
    });
  }
  return {
    loadAuthorizedContext,
    loadAuthorizedWorkspace
  };
}
async function assertPlanClosureAllowed(organizationId, planId, session) {
  const pointer = await models.Goal.exists({
    organizationId,
    planId,
    currentCompletionRequestId: {
      $exists: true,
      $ne: null
    }
  }).session(session);
  const pending = await records.CompletionRequest.aggregate([{
    $match: {
      organizationId: new mongoose.Types.ObjectId(String(organizationId)),
      planId: new mongoose.Types.ObjectId(String(planId))
    }
  }, {
    $lookup: {
      from: records.CompletionDecision.collection.name,
      let: {
        id: '$_id',
        goal: '$goalId',
        approver: '$approverEmployeeId'
      },
      pipeline: [{
        $match: {
          organizationId: new mongoose.Types.ObjectId(String(organizationId)),
          planId: new mongoose.Types.ObjectId(String(planId)),
          decision: {
            $in: ['confirmed', 'rejected']
          },
          $expr: {
            $and: [{
              $eq: ['$requestId', '$$id']
            }, {
              $eq: ['$goalId', '$$goal']
            }, {
              $eq: ['$actorEmployeeId', '$$approver']
            }]
          }
        }
      }],
      as: 'decision'
    }
  }, {
    $match: {
      decision: {
        $size: 0
      }
    }
  }, {
    $limit: 1
  }, {
    $project: {
      _id: 1
    }
  }]).session(session);
  assert(!pointer && !pending.length, 409, 'PENDING_COMPLETION', 'Resolve pending completion requests before closing the Plan');
}
module.exports = {
  models,
  hash,
  metadataReady,
  requestIntegrity,
  terminalIntegrity,
  mapRequest,
  evaluate,
  matchesCurrentProof,
  createTrustedLoaders,
  assertPlanClosureAllowed
};
