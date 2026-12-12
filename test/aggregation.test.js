'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ownConfig,
  validateConfig,
  validateProposal,
  combine,
  calculateAffected
} = require('../src/modules/goals/services/aggregation-engine');
const {
  createAggregationService
} = require('../src/modules/goals/services/aggregation.service');
const {
  ownProjection
} = require('../src/modules/goals/services/progress-integration');
const p = (reported, verified, verificationIncomplete = false) => ({
  reported,
  verified,
  verificationIncomplete
});
const children = (...ids) => ({
  mode: 'children_only',
  ownShareBps: 0,
  childShareBps: 10000,
  children: ids.map((goalId, i) => ({
    goalId,
    weightBps: ids.length === 1 ? 10000 : i === 0 ? 6000 : 4000
  }))
});
const blend = {
  ...children('b', 'f'),
  mode: 'blended',
  ownShareBps: 4000,
  childShareBps: 6000
};
const g = (id, scope, parentId, configuration, ownProgress, status = 'active') => ({
  id,
  scope,
  parentId,
  configuration,
  ownProgress,
  currentProgress: ownProgress,
  status,
  planId: 'p',
  organizationId: 'o',
  ownKRCount: 1,
  version: 3,
  approvalRevision: 2,
  checkInRevision: 4
});
const graph = () => ({
  complete: true,
  planId: 'p',
  organizationId: 'o',
  planStatus: 'active',
  goals: [g('o1', 'organization', null, children('d'), p(10, 10)), g('d', 'department', 'o1', blend, p(80, 60)), g('b', 'team', 'd', ownConfig(), p(80, 60)), g('f', 'team', 'd', ownConfig(), p(50, 40)), g('i', 'individual', 'o1', ownConfig(), p(100, 100))]
});
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
test('own mode', () => assert.deepEqual(combine(ownConfig(), p(80, 60), new Map()), p(80, 60)));
test('children only', () => assert.deepEqual(combine(children('b', 'f'), p(80, 60), new Map([['b', p(80, 60)], ['f', p(50, 40)]])), p(68, 52)));
test('blended', () => {
  const x = combine(blend, p(80, 60), new Map([['b', p(80, 60)], ['f', p(50, 40)]]));
  close(x.reported, 72.8);
  close(x.verified, 55.2);
});
test('cancelled retains zero weight', () => {
  const c = graph();
  c.goals.find(x => x.id === 'f').status = 'cancelled';
  const u = calculateAffected(c, ['f']);
  const d = u.find(x => x.id === 'd');
  close(d.progress.reported, 60.8);
  close(d.progress.verified, 45.6);
  assert.equal(d.progress.verificationIncomplete, true);
  close(u.find(x => x.id === 'o1').progress.reported, 60.8);
});
test('recursive parent updates', () => {
  const u = calculateAffected(graph(), ['b']);
  assert.deepEqual(u.map(x => x.id), ['b', 'd', 'o1']);
  close(u.at(-1).progress.reported, 72.8);
});
test('unselected alignment no effect', () => assert.deepEqual(calculateAffected(graph(), ['i']).map(x => x.id), ['i']));
test('skipped direct child', () => {
  const c = graph();
  c.goals[0].configuration = children('i');
  assert.deepEqual(calculateAffected(c, ['i']).map(x => x.id), ['i', 'o1']);
});
test('invalid weight total', () => assert.throws(() => validateConfig({
  ...blend,
  children: [{
    goalId: 'b',
    weightBps: 6000
  }]
})));
test('duplicate children', () => assert.throws(() => validateConfig({
  ...blend,
  children: [{
    goalId: 'b',
    weightBps: 6000
  }, {
    goalId: 'b',
    weightBps: 4000
  }]
})));
test('zero weight rejected', () => assert.throws(() => validateConfig({
  ...blend,
  children: [{
    goalId: 'b',
    weightBps: 0
  }, {
    goalId: 'f',
    weightBps: 10000
  }]
})));
test('cross Plan rejected', () => {
  const c = graph();
  c.goals[2].planId = 'bad';
  assert.throws(() => calculateAffected(c, ['b']));
});
test('cross organization rejected', () => {
  const c = graph();
  c.goals[2].organizationId = 'bad';
  assert.throws(() => calculateAffected(c, ['b']));
});
test('cycle rejected', () => {
  const c = graph();
  c.goals[0].parentId = 'b';
  assert.throws(() => calculateAffected(c, ['b']));
});
test('missing child rejected', () => {
  const c = graph();
  c.goals.splice(3, 1);
  assert.throws(() => calculateAffected(c, ['b']));
});
test('null propagates', () => {
  const c = graph();
  c.goals[2].ownProgress = p(null, 60, true);
  assert.equal(calculateAffected(c, ['b']).at(-1).progress.reported, null);
});
test('closed Plan locked', () => assert.throws(() => calculateAffected({
  ...graph(),
  planStatus: 'closed'
}, ['b'])));
test('incomplete graph blocked', () => assert.throws(() => calculateAffected({
  ...graph(),
  complete: false
}, ['b'])));
test('completed parent frozen', () => {
  const c = graph();
  c.goals[1].status = 'completed';
  assert.throws(() => calculateAffected(c, ['b']), {
    code: 'FROZEN_CONTRIBUTOR'
  });
});
test('new cancelled contributor rejected', () => {
  const c = graph();
  const parent = {
    ...c.goals[1],
    configuration: ownConfig()
  };
  assert.throws(() => validateProposal(parent, blend, c.goals.slice(2, 4).map(x => ({
    ...x,
    status: 'cancelled',
    authorized: true,
    canContribute: true
  }))));
});
test('own projection fallback uses sequence and not rejected', () => {
  const goal = {
    ...graph().goals[2],
    historyComplete: true,
    historyProvenanceValid: true
  };
  const k = {
    title: 'Measured KR',
    unit: 'items',
    id: 'kr',
    goalId: goal.id,
    organizationId: 'o',
    type: 'increase',
    baseline: 0,
    target: 10,
    evidenceRequired: true,
    history: [{
      sequence: 3,
      actual: 10,
      status: 'rejected'
    }, {
      sequence: 2,
      actual: 8,
      status: 'pending'
    }, {
      sequence: 1,
      actual: 6,
      status: 'accepted'
    }].map(x => ({
      ...x,
      goalId: goal.id,
      krId: 'kr',
      organizationId: 'o',
      goalVersion: 3
    }))
  };
  assert.deepEqual(ownProjection(goal, [k]), p(80, 60, true));
});
function serviceFixture() {
  const c = graph();
  const goal = {
    ...c.goals[1],
    configuration: ownConfig(),
    status: 'draft',
    approval: 'not_submitted',
    title: 'Department',
    currentSubmissionId: null
  };
  const ctx = {
    goal,
    plan: {
      id: 'p',
      organizationId: 'o',
      title: 'Banking',
      status: 'active'
    },
    visible: true,
    employeeId: 'e',
    organizationId: 'o',
    canConfigure: true,
    historyComplete: true,
    noCheckIns: true,
    definitionValid: true,
    childrenComplete: true,
    children: c.goals.slice(2, 4).map(x => ({
      ...x,
      authorized: true,
      canContribute: true,
      title: x.id
    }))
  };
  let committed;
  return {
    ctx,
    get committed() {
      return committed;
    },
    service: createAggregationService({
      repository: {
        getContext: async () => ctx,
        withWriteContext: async (a, id, work) => work(ctx, async x => {
          committed = x;
        })
      }
    })
  };
}
const body = {
  configuration: blend,
  reason: 'Define explicit contribution',
  confirmed: true,
  expectedVersion: 3,
  expectedApprovalRevision: 2,
  expectedCheckInRevision: 4
};
test('draft save increments definition version', async () => {
  const f = serviceFixture();
  const r = await f.service.save({}, 'd', body);
  assert.equal(r.version, 4);
  assert.equal(f.committed.audit.previous.mode, 'own_key_results');
  assert.equal(f.committed.audit.proposed.mode, 'blended');
});
test('active config mutation blocked', async () => {
  const f = serviceFixture();
  f.ctx.goal.status = 'active';
  await assert.rejects(f.service.save({}, 'd', body), {
    code: 'LOCKED'
  });
});
test('unauthorized save blocked', async () => {
  const f = serviceFixture();
  f.ctx.canConfigure = false;
  await assert.rejects(f.service.save({}, 'd', body), {
    code: 'FORBIDDEN'
  });
});
test('stale version blocked', async () => {
  const f = serviceFixture();
  await assert.rejects(f.service.save({}, 'd', {
    ...body,
    expectedVersion: 2
  }), {
    code: 'STALE_VERSION'
  });
});
test('hidden configured contributor cannot leak', async () => {
  const f = serviceFixture();
  f.ctx.goal.configuration = blend;
  f.ctx.children[1].authorized = false;
  await assert.rejects(f.service.get({}, 'd'), {
    code: 'UNAVAILABLE'
  });
});
test('client progress override rejected', async () => {
  const f = serviceFixture();
  await assert.rejects(f.service.save({}, 'd', {
    ...body,
    reportedProgress: 100
  }), {
    code: 'INVALID_INPUT'
  });
});
test('individuals cannot configure contributions, including skipped individual parents', () => {
  const c = graph(),
    parent = c.goals.at(-1);
  assert.throws(() => validateProposal(parent, children('b'), c.goals), {
    code: 'INVALID_SCOPE'
  });
});
test('duplicate graph records, same-scope edges, orphan parents and unsupported size fail closed', () => {
  for (const change of [c => c.goals.push({
    ...c.goals[0]
  }), c => {
    c.goals[2].scope = 'department';
  }, c => {
    c.goals[2].parentId = 'missing';
  }, c => {
    c.goals = Array.from({
      length: 2001
    }, () => ({
      ...c.goals[0]
    }));
  }]) {
    const c = graph();
    change(c);
    assert.throws(() => calculateAffected(c, ['b']));
  }
});
test('basis-point shares are integers with exact totals; positive children never auto-normalize', () => {
  for (const c of [{
    ...blend,
    ownShareBps: 3999
  }, {
    ...blend,
    ownShareBps: 4000.5,
    childShareBps: 5999.5
  }, {
    ...blend,
    children: [{
      goalId: 'b',
      weightBps: -1
    }, {
      goalId: 'f',
      weightBps: 10001
    }]
  }, {
    ...blend,
    extra: true
  }]) assert.throws(() => validateConfig(c));
});
test('no-change detection ignores object property order and child ordering', async () => {
  const f = serviceFixture();
  await assert.rejects(f.service.save({}, 'd', {
    ...body,
    configuration: {
      children: [],
      childShareBps: 0,
      ownShareBps: 10000,
      mode: 'own_key_results'
    }
  }), {
    code: 'NO_CHANGE'
  });
  assert.equal(f.committed, undefined);
});
test('unverified actual zero and pending newer measurements remain explicitly incomplete', () => {
  const goal = {
    ...graph().goals[2],
    historyComplete: true,
    historyProvenanceValid: true
  };
  const k = {
    id: 'kr',
    goalId: goal.id,
    organizationId: 'o',
    title: 'Count',
    unit: 'items',
    type: 'increase',
    baseline: 0,
    target: 100,
    evidenceRequired: false,
    history: [{
      sequence: 1,
      actual: 0,
      status: 'accepted'
    }, {
      sequence: 2,
      actual: 20,
      status: 'pending'
    }].map(x => ({
      ...x,
      goalId: goal.id,
      krId: 'kr',
      organizationId: 'o',
      goalVersion: 3
    }))
  };
  assert.deepEqual(ownProjection(goal, [k]), p(20, 0, true));
  assert.deepEqual(ownProjection(goal, []), p(null, null, true));
});
