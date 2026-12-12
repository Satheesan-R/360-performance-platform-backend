'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict');
const domain = require('../src/modules/goals/services/history-domain'),
  cursor = require('../src/modules/goals/services/history-cursor');
const {
  createHistoryService
} = require('../src/modules/goals/services/history.service');
const {
    buildEvents
  } = require('../src/modules/goals/services/history-context'),
  writer = require('../src/modules/goals/services/history-writer');
process.env.GOAL_HISTORY_CURSOR_KEY = 'a1'.repeat(32);
const id = '000000000000000000000001',
  plan = '000000000000000000000002',
  org = '000000000000000000000003';
test('bounded filters and inclusive leap-day UTC dates', () => {
  assert.deepEqual(domain.parseQuery({
    from: '2024-02-29',
    to: '2024-02-29',
    limit: '100'
  }), {
    from: '2024-02-29',
    to: '2024-02-29',
    limit: 100
  });
  assert.equal(domain.parseQuery().limit, 20);
});
for (const q of [{
  ownerId: id
}, {
  organizationId: org
}, {
  beforeSequence: '1',
  snapshotThrough: '2'
}, {
  limit: 0
}, {
  limit: 101
}, {
  limit: '2.5'
}, {
  from: '2023-02-29'
}, {
  from: '2025-02-01',
  to: '2025-01-01'
}, {
  category: 'secret'
}, {
  cursor: []
}]) test('reject invalid filter ' + JSON.stringify(q), () => assert.throws(() => domain.parseQuery(q), {
  status: 400
}));
test('cursor encrypts watermark, binds filters, rejects tampering and does not reveal sequence', () => {
  const token = cursor.seal({
    sequence: 1234,
    goalId: id
  });
  assert.deepEqual(cursor.open(token), {
    sequence: 1234,
    goalId: id
  });
  assert.ok(!Buffer.from(token, 'base64url').toString().includes('sequence'));
  assert.throws(() => cursor.open(token.slice(0, -6) + 'ABCDEF'));
  assert.equal(cursor.opaqueId(id, 'event').length, 43);
  assert.notEqual(cursor.opaqueId(id, 'event'), cursor.opaqueId(plan, 'event'));
});
test('projection independently redacts all private payloads and revisions', () => {
  const e = {
    id: 'opaque',
    sequence: 12,
    type: 'verification_rejected',
    occurredAt: '2026-01-01',
    version: 9,
    checkInRevision: 8,
    actorName: 'Private',
    reason: 'Secret',
    measurement: {
      actual: 99
    },
    progress: {
      before: {
        reported: 0,
        verified: null
      },
      after: {
        reported: 10,
        verified: null
      }
    },
    evidenceLinks: ['https://example.test/evidence']
  };
  const result = domain.project(e, {
    view: true,
    progress: true
  });
  assert.equal(result.version, null);
  assert.equal(result.measurement, null);
  assert.equal(result.reason, null);
  assert.deepEqual(result.evidenceLinks, []);
  assert.equal(result.sequence, undefined);
  assert.equal(result.progress.before.reported, 0);
  assert.equal(result.restricted, true);
});
test('HTTPS evidence allowlist rejects credentials and unsafe protocols', () => {
  for (const s of ['http://example.test', 'https://u:p@example.test', 'javascript:alert(1)', 'https://exa mple.test']) assert.equal(domain.safeLink(s), false);
  assert.equal(domain.safeLink('https://example.test/proof'), true);
});
test('fake active Mongo session cannot append history', async () => {
  await assert.rejects(writer.append({
    inTransaction: () => true
  }, {}, {}), {
    code: 'HISTORY_CONTEXT_REQUIRED'
  });
});
test('stable pagination excludes new events, rejects policy and filter drift', async () => {
  let highWater = 3,
    policy = 'A';
  const all = [3, 2, 1].map(sequence => ({
    event: {
      id: 'e' + sequence,
      goalId: id,
      planId: plan,
      organizationId: org,
      sequence,
      type: 'goal_created',
      occurredAt: '2026-01-01'
    },
    grant: {
      view: true
    }
  }));
  const service = createHistoryService({
    options: async () => ({
      goals: [],
      complete: true
    }),
    withReadContext: async (a, g, fn) => fn({
      goal: {
        id
      },
      coverage: 'partial',
      highWater,
      binding: {
        goalId: id,
        policy
      },
      readEvents: async q => all.filter(r => r.event.sequence <= q.highWater && (!q.before || r.event.sequence < q.before)).slice(0, q.limit)
    })
  });
  const first = await service.history({
    id
  }, id, {
    limit: 1
  });
  assert.ok(first.nextCursor);
  highWater = 4;
  all.unshift({
    ...all[0],
    event: {
      ...all[0].event,
      id: 'e4',
      sequence: 4
    }
  });
  const second = await service.history({
    id
  }, id, {
    limit: 1,
    cursor: first.nextCursor
  });
  assert.equal(second.events[0].id, 'e2');
  assert.equal(second.snapshotThrough, undefined);
  policy = 'B';
  await assert.rejects(service.history({
    id
  }, id, {
    limit: 1,
    cursor: first.nextCursor
  }), {
    code: 'STALE_CURSOR'
  });
  policy = 'A';
  await assert.rejects(service.history({
    id
  }, id, {
    limit: 2,
    cursor: first.nextCursor
  }), {
    code: 'STALE_CURSOR'
  });
});
function state() {
  return {
    plan: {
      status: 'active'
    },
    goals: [{
      _id: id,
      planId: plan,
      organizationId: org,
      title: 'Goal',
      status: 'active',
      version: 2
    }],
    keys: [{
      _id: 'key',
      goalId: id,
      title: 'Metric',
      startValue: 0,
      targetValue: 100,
      unit: 'items'
    }],
    checkIns: [],
    submissions: [],
    decisions: [],
    activations: [],
    verifications: [],
    aggregations: [],
    completions: [],
    progress: new Map([[id, {
      reported: 20,
      verified: 10
    }]])
  };
}
test('rejected actual is preserved independently of fallback progress', () => {
  const before = state(),
    after = state();
  const r = {
    _id: 'check',
    goalId: id,
    keyResultId: 'key',
    value: 87,
    sequence: 1,
    createdAt: new Date(),
    status: 'rejected'
  };
  before.checkIns = [r];
  after.checkIns = [r];
  after.verifications = [{
    _id: 'decision',
    goalId: id,
    checkInId: 'check',
    decision: 'rejected',
    decidedAt: new Date()
  }];
  after.progress.set(id, {
    reported: 20,
    verified: 0
  });
  const [e] = buildEvents(before, after);
  assert.equal(e.type, 'verification_rejected');
  assert.equal(e.measurement.actual, 87);
  assert.equal(e.measurement.status, 'rejected');
  assert.equal(e.progress.after.reported, 20);
});
test('correction reference and submission-time pending status are immutable', () => {
  const before = state(),
    after = state();
  const a = {
    _id: 'old',
    goalId: id,
    keyResultId: 'key',
    value: 10,
    sequence: 1,
    createdAt: new Date(),
    status: 'accepted'
  };
  before.checkIns = [a];
  after.checkIns = [a, {
    ...a,
    _id: 'new',
    value: 30,
    sequence: 2,
    correctsId: 'old'
  }];
  const [e] = buildEvents(before, after);
  assert.equal(e.type, 'check_in_corrected');
  assert.equal(e.measurement.correctsSequence, 1);
  assert.equal(e.measurement.status, 'pending');
});
test('legacy import preserves unknown names, status, definitions and snapshots', () => {
  const after = state();
  after.goals[0].createdAt = new Date();
  after.checkIns = [{
    _id: 'r',
    goalId: id,
    keyResultId: 'key',
    value: 44,
    sequence: 1,
    createdAt: new Date(),
    status: 'accepted'
  }];
  const events = buildEvents({
    ...state(),
    goals: [],
    keys: []
  }, after, {
    legacy: true
  });
  const e = events.find(x => x.type === 'check_in_submitted');
  assert.equal(e.measurement.actual, 44);
  assert.equal(e.measurement.status, null);
  assert.equal(e.measurement.target, null);
  assert.equal(e.actorName, null);
  assert.deepEqual(e.progress, {
    before: {
      reported: null,
      verified: null
    },
    after: {
      reported: null,
      verified: null
    }
  });
  assert.ok(!events.some(x => x.type === 'goal_activated'));
});
test('metadata initialization is not a fabricated aggregation revision', () => {
  const a = state();
  a.aggregations = [{
    _id: 'a',
    goalId: id,
    fromVersion: 1,
    toVersion: 1,
    createdAt: new Date(),
    proposed: {
      mode: 'own_key_results'
    }
  }];
  assert.equal(buildEvents(state(), a).length, 0);
});
test('parent recalculation records only effective changes without private child data', () => {
  const before = state(),
    after = state();
  before.goals.push({
    _id: 'parent',
    planId: plan,
    organizationId: org,
    status: 'active'
  });
  after.goals.push({
    ...before.goals[1]
  });
  before.progress.set('parent', {
    reported: 0,
    verified: null
  });
  after.progress.set('parent', {
    reported: 20,
    verified: null
  });
  after.checkIns = [{
    _id: 'r',
    goalId: id,
    keyResultId: 'key',
    value: 44,
    sequence: 1,
    createdAt: new Date()
  }];
  const p = buildEvents(before, after).find(e => e.type === 'progress_recalculated');
  assert.equal(p.goalId, 'parent');
  assert.equal(p.measurement, undefined);
  assert.equal(p.progress.before.reported, 0);
});
test('field grants bind canonical source family as well as source ID', () => {
  const {
    grants
  } = require('../src/modules/goals/services/history.policy');
  const c = {
    policy: {
      owner: false,
      self: id,
      allowedSources: [{
        sourceKind: 'approval-submission',
        sourceId: 'same-id'
      }],
      allowedRequests: []
    },
    base: {
      actor: {
        user: {
          _id: 'viewer'
        }
      }
    },
    visibleIds: new Set()
  };
  assert.equal(grants(c, {
    type: 'check_in_submitted',
    sourceKind: 'check-in',
    sourceId: 'same-id'
  }).measurement, false);
  assert.equal(grants(c, {
    type: 'approval_submitted',
    sourceKind: 'approval-submission',
    sourceId: 'same-id'
  }).reason, true);
});
