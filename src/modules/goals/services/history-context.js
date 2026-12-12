'use strict';

const mongoose = require('mongoose'),
  {
    assert
  } = require('./history-domain');
const Goal = require('../models/goal'),
  Plan = require('../models/goalplan'),
  Key = require('../models/keyresult');
const approval = require('../models/approval-records'),
  completion = require('../models/completion-records');
const sources = () => ({
  keys: Key,
  checkIns: require('../models/goalcheckin'),
  submissions: approval.Submission,
  decisions: approval.Decision,
  activations: approval.Activation,
  verifications: require('../models/verification-decision').VerificationDecision,
  aggregations: require('../models/aggregation-change').AggregationChange,
  completions: completion.CompletionEvent
});
async function capture(planId, organizationId, session) {
  const scope = {
      planId,
      organizationId
    },
    plan = await Plan.findOne({
      _id: planId,
      organizationId
    }).session(session).lean();
  assert(plan, 404, 'UNAVAILABLE', 'Goal Plan unavailable');
  const goals = await Goal.find(scope).session(session).lean(),
    result = {
      plan,
      goals,
      progress: new Map()
    };
  // Historical snapshots come only from the authoritative engine in this transaction.
  // Unsupported legacy data stays unavailable, never reconstructed from cached percentages.
  try {
    const engine = require('./progress-integration'),
      graph = engine.effectiveGraph(await engine.loadPlanGraph({
        planId,
        organizationId,
        session
      }));
    for (const g of graph.goals) result.progress.set(String(g.id), g.currentProgress);
  } catch (e) {
    if (!e.statusCode && !e.status) throw e;
  }
  for (const [name, Model] of Object.entries(sources())) {
    assert(Model, 503, 'HISTORY_SOURCE_UNAVAILABLE', 'Historical source unavailable');
    // Decision records lack planId; scope through the already tenant-scoped Goal set.
    result[name] = await Model.find({
      organizationId,
      goalId: {
        $in: goals.map(g => g._id)
      }
    }).session(session).lean();
  }
  return result;
}
async function trustedActor(auth, session) {
  const user = await require('../../auth/models/usermodel').findOne({
    _id: auth?.id,
    status: 'active'
  }).session(session).lean();
  assert(user?.employee, 403, 'HISTORY_IDENTITY_REQUIRED', 'A mapped Employee identity is required for Goal history');
  const Employee = require('../../auth/models/employee'),
    User = require('../../auth/models/usermodel');
  const e = await Employee.findById(user.employee).session(session).lean();
  assert(e?.organizationId && (!e.user || String(e.user) === String(user._id)), 403, 'HISTORY_IDENTITY_REQUIRED', 'Employee identity unavailable');
  assert(await require('../../organization/models/organization').exists({
    _id: e.organizationId,
    status: 'active'
  }).session(session), 403, 'HISTORY_IDENTITY_REQUIRED', 'Actor organization is unavailable');
  assert((await User.countDocuments({
    employee: e._id
  }).session(session)) === 1 && (await Employee.countDocuments({
    user: user._id
  }).session(session)) <= 1, 403, 'HISTORY_IDENTITY_REQUIRED', 'Employee identity is ambiguous');
  return {
    employeeId: e._id,
    userId: user._id,
    organizationId: e.organizationId,
    name: [e.firstName, e.lastName].filter(Boolean).join(' ') || null
  };
}
function revision(g) {
  return Object.fromEntries(['version', 'approvalRevision', 'checkInRevision', 'completionRevision'].map(k => [k, Number.isSafeInteger(g?.[k]) ? g[k] : null]));
}
function definitions(k) {
  return {
    title: k.title,
    type: k.type,
    baseline: k.startValue,
    target: k.targetValue,
    unit: k.unit,
    evidenceRequired: k.evidenceRequired
  };
}
function buildEvents(before, after, {
  legacy = false
} = {}) {
  const events = [],
    old = new Map(before.goals.map(g => [String(g._id), g])),
    goals = new Map(after.goals.map(g => [String(g._id), g]));
  const add = (g, type, kind, source, time, payload = {}) => {
    if (!g || !time || !Number.isFinite(+new Date(time))) return;
    assert(!source.planId || String(source.planId) === String(g.planId), 409, 'HISTORY_SOURCE_MISMATCH', 'Event source Plan association is invalid');
    const sourceId = String(source._id),
      eventKey = kind + ':' + sourceId + ':' + type;
    const parts = [source.ownerEmployeeId, source.submittedByEmployeeId, source.approverEmployeeId, source.actorEmployeeId, source.requestedByEmployeeId, source.verifierEmployeeId].filter(Boolean);
    events.push({
      goalId: g._id,
      planId: g.planId,
      organizationId: g.organizationId,
      type,
      sourceKind: kind,
      sourceId,
      eventKey,
      occurredAt: new Date(time),
      ...revision(legacy ? source : g),
      actorEmployeeId: source.actorEmployeeId || source.submittedByEmployeeId || source.verifierEmployeeId || null,
      actorUserId: source.actorUserId || source.submittedByUserId || source.verifierUserId || source.updatedBy || source.createdBy || null,
      actorName: source.actorName || source.submittedByName || source.verifierName || null,
      participants: parts,
      ...payload
    });
  };
  for (const g of after.goals) {
    const prev = old.get(String(g._id));
    if (!prev) {
      add(g, 'goal_created', 'goal', g, g.createdAt, {
        actorEmployeeId: g.createdByEmployeeId || null,
        ...(legacy ? {
          version: null,
          approvalRevision: null,
          checkInRevision: null,
          completionRevision: null
        } : {}),
        definition: legacy ? null : {
          title: g.title,
          description: g.description || ''
        }
      });
      continue;
    }
    if (!legacy && ['title', 'description', 'standaloneReason'].some(k => JSON.stringify(g[k]) !== JSON.stringify(prev[k]))) add(g, 'definition_changed', 'goal-definition', {
      ...g,
      _id: String(g._id) + ':' + (g.version || new Date(g.updatedAt).getTime())
    }, g.updatedAt, {
      definition: {
        before: {
          title: prev.title,
          description: prev.description
        },
        after: {
          title: g.title,
          description: g.description
        }
      }
    });
    if (!legacy && g.status === 'cancelled' && prev.status !== 'cancelled') add(g, 'goal_cancelled', 'goal-cancellation', g, g.updatedAt, {
      workflow: {
        from: prev.status,
        to: g.status
      }
    });
  }
  for (const [family, rows] of Object.entries(sources())) {
    const prior = new Map((before[family] || []).map(x => [String(x._id), x]));
    for (const s of after[family] || []) {
      const prev = prior.get(String(s._id)),
        g = goals.get(String(s.goalId));
      if (!g) continue;
      if (prev) {
        if (family === 'keys' && !legacy && (JSON.stringify(definitions(s)) !== JSON.stringify(definitions(prev)) || +new Date(s.updatedAt) !== +new Date(prev.updatedAt) && g.version !== old.get(String(g._id))?.version)) add(g, 'kr_updated', 'kr-revision', {
          ...s,
          _id: String(s._id) + ':' + g.version
        }, s.updatedAt, {
          definition: {
            before: definitions(prev),
            after: definitions(s)
          }
        });
        continue;
      }
      if (family === 'keys') {
        add(g, 'kr_created', 'key-result', s, s.createdAt, {
          definition: legacy ? null : definitions(s)
        });
        continue;
      }
      if (family === 'submissions') {
        add(g, 'approval_submitted', 'approval-submission', s, s.submittedAt, {
          workflow: {
            from: null,
            to: 'pending'
          },
          participants: [s.ownerEmployeeId, s.submittedByEmployeeId, s.approverEmployeeId].filter(Boolean)
        });
        continue;
      }
      if (family === 'decisions') {
        const sub = after.submissions.find(x => String(x._id) === String(s.submissionId));
        add(g, 'approval_' + s.status, 'approval-decision', s, s.decidedAt, {
          reason: s.reason,
          workflow: {
            from: 'pending',
            to: s.status
          },
          participants: [s.actorEmployeeId, sub?.ownerEmployeeId, sub?.submittedByEmployeeId, sub?.approverEmployeeId].filter(Boolean)
        });
        continue;
      }
      if (family === 'activations') {
        add(g, 'goal_activated', 'activation', s, s.activatedAt, {
          workflow: {
            from: 'draft',
            to: 'active'
          }
        });
        continue;
      }
      if (family === 'completions') {
        const requestId = String(s.requestId);
        // Additional request participants are attached by the writer/read policy from trusted records.
        add(g, s.type, 'completion-event', s, s.createdAt, {
          reason: s.reason,
          workflow: {
            from: s.type === 'completion_requested' ? null : 'pending',
            to: s.type.replace('completion_', '')
          },
          provenance: {
            requestId
          }
        });
        continue;
      }
      if (family === 'aggregations') {
        if (s.fromVersion === s.toVersion) continue; // An old metadata initialization is not a business configuration change.
        const config = s.proposed,
          children = config?.children || [];
        add(g, 'aggregation_changed', 'aggregation-change', s, s.createdAt, {
          reason: s.reason,
          aggregation: {
            mode: config?.mode,
            ownShareBps: config?.ownShareBps,
            childShareBps: config?.childShareBps,
            contributors: children.map(c => ({
              title: legacy ? null : goals.get(String(c.goalId))?.title || null,
              weightBps: c.weightBps
            }))
          },
          contributorIds: children.map(x => x.goalId)
        });
        continue;
      }
      const r = family === 'checkIns' ? s : after.checkIns.find(x => String(x._id) === String(s.checkInId));
      if (!r) continue;
      const k = after.keys.find(x => String(x._id) === String(r.keyResultId));
      const corrected = after.checkIns.find(x => String(x._id) === String(r.correctsId));
      const measurement = {
        krTitle: legacy ? null : k?.title || null,
        actual: r.value,
        baseline: legacy ? null : k?.startValue ?? null,
        target: legacy ? null : k?.targetValue ?? null,
        unit: legacy ? null : k?.unit || null,
        sequence: r.sequence,
        correctsSequence: corrected?.sequence ?? null,
        status: family === 'verifications' ? s.decision : legacy && !(r.actorEmployeeId && r.ownerEmployeeId && r.updatedBy && Number.isSafeInteger(r.goalVersion) && r.goalVersion > 0 && Array.isArray(r.evidenceLinks)) ? null : 'pending'
      };
      add(g, family === 'checkIns' ? r.correctsId ? 'check_in_corrected' : 'check_in_submitted' : 'verification_' + s.decision, family === 'checkIns' ? 'check-in' : 'verification-decision', s, family === 'checkIns' ? r.createdAt : s.decidedAt, {
        measurement,
        reason: family === 'verifications' ? s.reason : r.note,
        evidenceLinks: Array.isArray(r.evidenceLinks) ? r.evidenceLinks : [],
        participants: [r.ownerEmployeeId, r.actorEmployeeId, s.verifierEmployeeId].filter(Boolean),
        actorEmployeeId: family === 'verifications' ? s.verifierEmployeeId : r.actorEmployeeId,
        actorUserId: family === 'verifications' ? s.verifierUserId : r.updatedBy,
        actorName: (family === 'verifications' ? s.verifierName : r.actorName) ?? null,
        provenance: {
          checkInId: String(r._id),
          keyResultId: String(r.keyResultId)
        }
      });
    }
  }
  if (!legacy && before.plan.status !== after.plan.status && ['closed', 'archived'].includes(after.plan.status)) for (const g of after.goals) add(g, 'plan_' + after.plan.status, 'plan-transition', {
    ...after.plan,
    _id: String(after.plan._id) + ':' + after.plan.status + ':' + new Date(after.plan.updatedAt).getTime()
  }, after.plan.updatedAt, {
    workflow: {
      from: before.plan.status,
      to: after.plan.status
    }
  });
  if (!legacy) {
    const roots = new Set(events.map(e => String(e.goalId))),
      source = events[0];
    if (source) for (const g of after.goals) {
      const p = before.progress.get(String(g._id)),
        next = after.progress.get(String(g._id));
      if (!roots.has(String(g._id)) && p && next && JSON.stringify(p) !== JSON.stringify(next)) add(g, 'progress_recalculated', 'recursive-progress', {
        _id: source.sourceKind + ':' + source.sourceId + ':' + source.type
      }, source.occurredAt, {
        contributorIds: [],
        aggregation: null
      });
    }
  }
  for (const e of events) {
    e.progress = {
      before: legacy ? {
        reported: null,
        verified: null
      } : before.progress.get(String(e.goalId)) || {
        reported: null,
        verified: null
      },
      after: legacy ? {
        reported: null,
        verified: null
      } : e.type === 'goal_created' ? {
        reported: 0,
        verified: null
      } : after.progress.get(String(e.goalId)) || {
        reported: null,
        verified: null
      }
    };
  }
  return events.sort((a, b) => +a.occurredAt - +b.occurredAt || a.eventKey.localeCompare(b.eventKey));
}
module.exports = {
  capture,
  trustedActor,
  buildEvents,
  revision,
  sources
};
