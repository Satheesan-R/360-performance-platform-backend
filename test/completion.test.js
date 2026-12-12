require('node:test').beforeEach(t => require('./fixtures/history-test-context').mockHistory(t));
const test = require('node:test'),
  a = require('node:assert/strict');
const {
  evaluateCompletion
} = require('../src/modules/goals/services/completion-engine');
const {
  createCompletionService,
  parse
} = require('../src/modules/goals/services/completion.service');
const {
  ownConfig
} = require('../src/modules/goals/services/aggregation-engine');
const kr = (id, g, actual = 10, type = 'increase', baseline = 0, target = 10) => ({
  id,
  title: 'Measured KR',
  goalId: g,
  organizationId: 'o',
  type,
  baseline,
  target,
  unit: type === 'milestone' ? 'completion' : 'APIs',
  evidenceRequired: true,
  history: [{
    id: 'm' + id,
    goalId: g,
    krId: id,
    organizationId: 'o',
    goalVersion: 3,
    sequence: 1,
    status: 'accepted',
    actual,
    decisionId: 'd' + id,
    decisionValid: true,
    evidenceLinks: ['https://example.com/report']
  }]
});
const goal = (id = 'g', scope = 'individual', parentId = null) => ({
  id,
  scope,
  parentId,
  planId: 'p',
  organizationId: 'o',
  ownerId: 'owner',
  status: 'active',
  approval: 'approved',
  approvedVersion: 3,
  approvalValid: true,
  approvedSubmissionId: 's',
  definitionValid: true,
  pendingWorkClear: true,
  membershipValid: true,
  version: 3,
  approvalRevision: 2,
  checkInRevision: 6,
  completionRevision: 0,
  currentCompletionRequestId: null,
  configuration: ownConfig(),
  historyComplete: true,
  historyProvenanceValid: true,
  keyResults: [kr('k' + id, id)]
});
const graph = (...goals) => ({
  goals,
  planId: 'p',
  organizationId: 'o',
  complete: true
});
const ev = g => evaluateCompletion(graph(g), g.id);
const change = (g, patch) => Object.assign(g.keyResults[0].history[0], patch);
const aggregate = (mode = 'children_only') => {
  const p = goal('pgoal', 'department'),
    c = goal('child', 'individual', 'pgoal');
  p.configuration = {
    mode,
    ownShareBps: mode === 'blended' ? 4000 : 0,
    childShareBps: mode === 'blended' ? 6000 : 10000,
    children: [{
      goalId: 'child',
      weightBps: 10000
    }]
  };
  c.status = 'completed';
  c.completionProofValid = true;
  c.confirmedCompletionId = 'cc';
  return [p, c];
};
test('verified increase target', () => a.equal(ev(goal()).eligible, true));
test('rounded 100 is not completion', () => {
  const g = goal();
  change(g, {
    actual: 9.9999
  });
  a.equal(ev(g).eligible, false);
});
test('overachievement allowed', () => {
  const g = goal();
  change(g, {
    actual: 12
  });
  a.equal(ev(g).eligible, true);
});
test('decrease actual threshold', () => {
  const g = goal();
  g.keyResults = [kr('d', 'g', 5, 'decrease', 20, 5)];
  a.equal(ev(g).eligible, true);
  change(g, {
    actual: 5.00001
  });
  a.equal(ev(g).eligible, false);
});
test('binary milestone incomplete', () => {
  const g = goal();
  g.keyResults = [kr('m', 'g', 0, 'milestone', 0, 1)];
  a.equal(ev(g).eligible, false);
  change(g, {
    actual: 1
  });
  a.equal(ev(g).eligible, true);
});
test('no accepted proof', () => {
  const g = goal();
  g.keyResults[0].history = [];
  a.equal(ev(g).eligible, false);
});
test('pending latest blocks', () => {
  const g = goal();
  const h = g.keyResults[0].history;
  h.push({
    ...h[0],
    id: 'new',
    sequence: 2,
    status: 'pending'
  });
  a.equal(ev(g).eligible, false);
});
test('older pending blocks closure', () => {
  const g = goal();
  const h = g.keyResults[0].history;
  h[0].sequence = 2;
  h.push({
    ...h[0],
    id: 'old',
    sequence: 1,
    status: 'pending'
  });
  a.equal(ev(g).eligible, false);
});
test('rejected latest fallback', () => {
  const g = goal();
  const h = g.keyResults[0].history;
  h.push({
    ...h[0],
    id: 'new',
    sequence: 2,
    status: 'rejected',
    actual: 2
  });
  a.equal(ev(g).eligible, true);
});
test('invalid acceptance provenance', () => {
  const g = goal();
  change(g, {
    decisionValid: false
  });
  a.equal(ev(g).eligible, false);
});
test('missing evidence blocks', () => {
  const g = goal();
  change(g, {
    evidenceLinks: []
  });
  a.equal(ev(g).eligible, false);
});
test('children only can omit own KRs', () => {
  const [p, c] = aggregate();
  p.keyResults = [];
  a.equal(evaluateCompletion(graph(p, c), p.id).eligible, true);
});
test('blended requires own targets', () => {
  const [p, c] = aggregate('blended');
  change(p, {
    actual: 9
  });
  a.equal(evaluateCompletion(graph(p, c), p.id).eligible, false);
});
test('cancelled child blocks', () => {
  const [p, c] = aggregate();
  c.status = 'cancelled';
  a.equal(evaluateCompletion(graph(p, c), p.id).eligible, false);
});
test('active child not yet confirmed', () => {
  const [p, c] = aggregate();
  c.status = 'active';
  a.equal(evaluateCompletion(graph(p, c), p.id).eligible, false);
});
test('unselected aligned child irrelevant', () => {
  const [p, c] = aggregate();
  const ignored = goal('ignored', 'individual', p.id);
  a.equal(evaluateCompletion(graph(p, c, ignored), p.id).eligible, true);
});
test('missing configured child fails closed', () => {
  const [p] = aggregate();
  a.throws(() => ev(p), /Invalid configured/);
});
test('cross plan blocked', () => {
  const [p, c] = aggregate();
  c.planId = 'wrong';
  a.throws(() => evaluateCompletion(graph(p, c), p.id), /Invalid completion graph/);
});
test('invalid weights blocked', () => {
  const [p, c] = aggregate();
  p.configuration.children[0].weightBps = 9999;
  a.throws(() => evaluateCompletion(graph(p, c), p.id));
});
function setup() {
  const g = goal();
  let r = null,
    d = null;
  const ctx = {
    visible: true,
    employeeId: 'owner',
    organizationId: 'o',
    goal: g,
    plan: {
      id: 'p',
      organizationId: 'o',
      status: 'active'
    },
    graph: graph(g),
    canRequest: true,
    canDecide: true,
    canConfirm: true,
    approver: {
      id: 'superior',
      organizationId: 'o',
      eligible: true
    },
    pendingRequestAbsent: true,
    terminalDecisionAbsent: true
  };
  const service = createCompletionService({
    repository: {
      listAuthorized: async () => ({}),
      withWriteContext: async (actor, id, rid, fn) => {
        ctx.employeeId = actor;
        ctx.request = r;
        ctx.pendingRequestAbsent = !g.currentCompletionRequestId;
        ctx.terminalDecisionAbsent = !d || d.requestId !== rid;
        return fn(ctx, async op => {
          g.completionRevision++;
          if (op.kind === 'request') {
            r = op.request;
            g.currentCompletionRequestId = r.id;
          } else {
            d = op.decision;
            g.currentCompletionRequestId = null;
            if (d.decision === 'confirmed') g.status = 'completed';
          }
        });
      }
    },
    newId: () => `r${g.completionRevision + 1}`
  });
  const b = () => ({
    expectedVersion: g.version,
    expectedApprovalRevision: g.approvalRevision,
    expectedCheckInRevision: g.checkInRevision,
    expectedCompletionRevision: g.completionRevision,
    reason: '',
    confirmed: true
  });
  return {
    g,
    ctx,
    service,
    b,
    get r() {
      return r;
    },
    get d() {
      return d;
    }
  };
}
test('request and independent confirmation', async () => {
  const s = setup();
  const r = await s.service.request('owner', 'g', s.b());
  a.equal(s.g.status, 'active');
  await s.service.decide('superior', 'g', r.requestId, {
    ...s.b(),
    decision: 'confirmed'
  });
  a.equal(s.g.status, 'completed');
  a.equal(s.g.completionRevision, 2);
});
test('reject then request again preserves snapshot', async () => {
  const s = setup();
  const r = await s.service.request('owner', 'g', s.b());
  const saved = structuredClone(s.r);
  await s.service.decide('superior', 'g', r.requestId, {
    ...s.b(),
    decision: 'rejected',
    reason: 'Review again'
  });
  a.equal(s.g.status, 'active');
  a.deepEqual(s.r, saved);
  const next = await s.service.request('owner', 'g', s.b());
  a.notEqual(next.requestId, r.requestId);
});
test('self confirmation blocked', async () => {
  const s = setup();
  const r = await s.service.request('owner', 'g', s.b());
  await a.rejects(s.service.decide('owner', 'g', r.requestId, {
    ...s.b(),
    decision: 'confirmed'
  }), /Independent/);
});
test('wrong actor request denied', async () => {
  const s = setup();
  await a.rejects(s.service.request('other', 'g', s.b()), /owner/);
});
test('missing superior blocks', async () => {
  const s = setup();
  s.ctx.approver.eligible = false;
  await a.rejects(s.service.request('owner', 'g', s.b()), /superior/);
});
test('stale proof cannot confirm but can reject', async () => {
  const s = setup();
  const r = await s.service.request('owner', 'g', s.b());
  s.g.checkInRevision++;
  await a.rejects(s.service.decide('superior', 'g', r.requestId, {
    ...s.b(),
    decision: 'confirmed'
  }), /changed/);
  await s.service.decide('superior', 'g', r.requestId, {
    ...s.b(),
    decision: 'rejected',
    reason: 'New measurement'
  });
  a.equal(s.g.status, 'active');
});
test('stale revisions rejected', async () => {
  const s = setup();
  const b = s.b();
  await s.service.request('owner', 'g', b);
  await a.rejects(s.service.request('owner', 'g', b), /Reload/);
});
test('closed plan blocks', async () => {
  const s = setup();
  s.ctx.plan.status = 'closed';
  await a.rejects(s.service.request('owner', 'g', s.b()), /active/);
});
test('client fields forbidden', () => {
  const s = setup();
  a.throws(() => parse({
    ...s.b(),
    ownerId: 'x'
  }), /Unexpected/);
});
test('reject reason required', () => {
  const s = setup();
  a.throws(() => parse({
    ...s.b(),
    decision: 'rejected'
  }, true), /reason/);
});
test('restricted evidence blocks confirmation', async () => {
  const s = setup();
  const r = await s.service.request('owner', 'g', s.b());
  s.ctx.canConfirm = false;
  await a.rejects(s.service.decide('superior', 'g', r.requestId, {
    ...s.b(),
    decision: 'confirmed'
  }), /authorized review/);
});
