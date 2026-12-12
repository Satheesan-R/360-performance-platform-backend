'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose'),
  jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage14-isolated-http-secret';
process.env.GOAL_HISTORY_CURSOR_KEY = 'b2'.repeat(32);
const app = require('../src/app'),
  storage = require('../src/modules/goals/models/goal-history-event');
const {
  authenticatedFixture
} = require('./fixtures/history-test-context');
const Goal = require('../src/modules/goals/models/goal'),
  Plan = require('../src/modules/goals/models/goalplan'),
  Key = require('../src/modules/goals/models/keyresult');
const Organization = require('../src/modules/organization/models/organization'),
  User = require('../src/modules/auth/models/usermodel'),
  Employee = require('../src/modules/auth/models/employee');
test('Stage14 real HTTP/JWT/restricted MongoDB transactional history and authorized opaque pagination', {
  skip: !process.env.GOALS_HISTORY_TEST_URI
}, async t => {
  const {
    db
  } = await authenticatedFixture(t, 'GOALS_HISTORY_TEST_URI');
  let serial = 0;
  const org = await Organization.create({
    name: 'History isolated',
    code: 'H14',
    status: 'active',
    timezone: 'Asia/Colombo'
  });
  async function person(role = 'employee', extra = {}) {
    const employee = await Employee.create({
      organizationId: org._id,
      firstName: 'History',
      lastName: String(++serial),
      employeeNumber: 'H14-' + serial,
      workEmail: 'h14-' + serial + '@example.test',
      ...extra
    });
    const user = await User.create({
      employee: employee._id,
      email: employee.workEmail,
      role,
      status: 'active'
    });
    await Employee.updateOne({
      _id: employee._id
    }, {
      $set: {
        user: user._id
      }
    });
    return {
      employee,
      user,
      token: jwt.sign({
        id: String(user._id),
        role: 'admin'
      }, process.env.JWT_SECRET)
    };
  }
  const manager = await person('tech_lead'),
    owner = await person('employee', {
      managerId: manager.employee._id
    }),
    peer = await person(),
    hr = await person('hr');
  const plan = await Plan.create({
    organizationId: org._id,
    name: 'History delivery',
    startDate: '2000-01-01',
    endDate: '2099-12-31',
    status: 'active',
    approvalRequired: true,
    version: 1,
    graceDays: 5,
    createdBy: hr.user._id
  });
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  t.after(() => new Promise(r => server.close(r)));
  async function req(actor, path, body, method = body === undefined ? 'GET' : 'POST') {
    const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals' + path, {
      method,
      headers: {
        ...(actor ? {
          Authorization: 'Bearer ' + actor.token
        } : {}),
        ...(body !== undefined ? {
          'Content-Type': 'application/json'
        } : {})
      },
      ...(body !== undefined ? {
        body: JSON.stringify(body)
      } : {})
    });
    return {
      status: r.status,
      body: await r.json(),
      cache: r.headers.get('cache-control')
    };
  }
  const ok = (r, status = 200) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body.data;
  };
  async function create() {
    const result = ok(await req(owner, '/objectives', {
      mode: 'propose',
      scope: 'individual',
      planId: String(plan._id),
      title: 'Personal outcome ' + ++serial,
      standaloneReason: 'Independent delivery'
    }), 201);
    const g = await Goal.findById(result.id).lean();
    assert.ok(g);
    return g;
  }
  const g = await create(),
    base = '/objectives/' + g._id,
    history = base + '/progress-history';
  async function rev() {
    const a = await Goal.findById(g._id).lean();
    return {
      expectedVersion: a.version,
      expectedApprovalRevision: a.approvalRevision,
      expectedCheckInRevision: a.checkInRevision
    };
  }
  async function approval(action, actor = owner, extra = {}) {
    const current = await Goal.findById(g._id).lean(),
      path = action === 'submit' ? '/approval/submissions' : action === 'activate' ? '/activate' : '/approval/submissions/' + current.currentSubmissionId + '/decision';
    return req(actor, base + path, {
      expectedVersion: current.version,
      expectedApprovalRevision: current.approvalRevision,
      ...extra
    });
  }
  await t.test('creation records exactly one complete zero-progress draft event and does not change business revisions', async () => {
    const events = await storage.HistoryEvent.find({
      goalId: g._id
    }).lean();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'goal_created');
    assert.deepEqual(events[0].progress.after.reported, 0);
    assert.equal(events[0].progress.after.verified, null);
    assert.equal(g.version, 1);
    assert.equal(g.historyCoverage, 'complete');
    assert.equal(g.historySequence, 1);
  });
  await t.test('real history GET/options authenticate and hide inaccessible Goals', async () => {
    assert.equal((await req(null, history)).status, 401);
    assert.equal((await req(peer, history)).status, 404);
    const r = await req(owner, history);
    const data = ok(r);
    assert.equal(r.cache, 'private, no-store');
    assert.equal(data.events[0].sequence, undefined);
    assert.equal(data.snapshotThrough, undefined);
    assert.notEqual(data.events[0].id, String((await storage.HistoryEvent.findOne())._id));
    assert.ok(ok(await req(owner, '/progress-history/options')).goals.some(x => x.id === String(g._id)));
    assert.ok(!ok(await req(peer, '/progress-history/options')).goals.some(x => x.id === String(g._id)));
  });
  const definition = {
    title: 'Delivered items',
    type: 'increase',
    baseline: 0,
    target: 100,
    unit: 'items',
    evidenceRequired: false
  };
  await t.test('Stage06 definition revisions append independently with real server actor provenance', async () => {
    ok(await req(owner, base + '/key-results', {
      ...definition,
      expectedVersion: 1
    }), 201);
    const key = await Key.findOne({
      goalId: g._id
    }).lean();
    ok(await req(owner, base + '/key-results/' + key._id, {
      ...definition,
      title: 'Delivery metric',
      expectedVersion: 2
    }, 'PATCH'));
    const events = await storage.HistoryEvent.find({
      goalId: g._id
    }).sort({
      sequence: 1
    }).lean();
    assert.deepEqual(events.map(e => e.type), ['goal_created', 'kr_created', 'kr_updated']);
    assert.equal(String(events[2].actorEmployeeId), String(owner.employee._id));
    assert.equal(events[2].definition.before.title, 'Delivered items');
    assert.equal(events[2].definition.after.title, 'Delivery metric');
  });
  await t.test('submission, withdrawal and independent decisions record successful operations once', async () => {
    ok(await approval('submit'));
    const current = await Goal.findById(g._id).lean();
    ok(await req(owner, base + '/approval/submissions/' + current.currentSubmissionId + '/withdraw', {
      expectedVersion: current.version,
      expectedApprovalRevision: current.approvalRevision
    }));
    ok(await approval('submit'));
    ok(await approval('decide', manager, {
      decision: 'approve',
      confirmed: true
    }));
    ok(await approval('activate'));
    const types = (await storage.HistoryEvent.find({
      goalId: g._id
    }).lean()).map(e => e.type);
    for (const name of ['approval_submitted', 'approval_withdrawn', 'approval_approved', 'goal_activated']) assert.ok(types.includes(name), name);
    assert.equal(types.filter(x => x === 'approval_submitted').length, 2);
  });
  const key = await Key.findOne({
      goalId: g._id
    }).lean(),
    checkPath = base + '/key-results/' + key._id + '/check-ins';
  let first, second;
  async function submit(actual, extra = {}) {
    return ok(await req(owner, checkPath, {
      actual,
      comment: 'Private original measurement',
      evidenceLinks: ['https://example.test/proof'],
      ...(await rev()),
      ...extra
    }), 201).record;
  }
  async function decide(r, decision) {
    return ok(await req(manager, checkPath + '/' + r.id + '/decision', {
      ...(await rev()),
      expectedSequence: r.sequence,
      decision,
      confirmed: true,
      reason: decision === 'rejected' ? 'Private evidence rejected' : ''
    }));
  }
  await t.test('manual check-in and rejected achievement preserve raw actual and separate progress', async () => {
    first = await submit(87);
    await decide(first, 'rejected');
    const events = await storage.HistoryEvent.find({
        goalId: g._id
      }).lean(),
      submitted = events.find(e => e.type === 'check_in_submitted'),
      rejected = events.find(e => e.type === 'verification_rejected');
    assert.equal(submitted.measurement.status, 'pending');
    assert.equal(rejected.measurement.actual, 87);
    assert.equal(rejected.measurement.status, 'rejected');
    assert.equal(rejected.progress.after.reported, 0);
    assert.equal(rejected.progress.after.verified, 0);
  });
  await t.test('correction then acceptance retain the old rejected payload and correction sequence', async () => {
    second = await submit(100, {
      correctsId: first.id,
      comment: 'Corrected original measurement'
    });
    await decide(second, 'accepted');
    const events = await storage.HistoryEvent.find({
        goalId: g._id
      }).lean(),
      corrected = events.find(e => e.type === 'check_in_corrected'),
      accepted = events.find(e => e.type === 'verification_accepted');
    assert.equal(corrected.measurement.correctsSequence, 1);
    assert.equal(accepted.progress.after.verified, 100);
    assert.equal(events.find(e => e.type === 'verification_rejected').measurement.actual, 87);
  });
  await t.test('event visibility is applied before pagination; HR receives no private measurements or revision counters', async () => {
    const data = ok(await req(hr, history + '?limit=2'));
    assert.equal(data.events.length, 2);
    assert.ok(data.events.every(e => !['measurement', 'approval', 'verification'].includes(e.category)));
    assert.ok(data.events.every(e => e.measurement === null && e.reason === null && e.version === null && e.checkInRevision === null && e.evidenceLinks.length === 0));
    assert.equal(data.nextBeforeSequence, undefined);
    assert.equal(ok(await req(hr, history + '?category=measurement')).events.length, 0);
    const personal = ok(await req(owner, history + '?category=measurement'));
    assert.equal(personal.events[0].measurement.actual, 100);
    assert.equal(personal.events[0].evidenceLinks.length, 1);
  });
  await t.test('inclusive UTC date filters and strict query allowlist use real database filtering', async () => {
    const day = new Date().toISOString().slice(0, 10);
    assert.ok(ok(await req(owner, history + '?from=' + day + '&to=' + day)).events.length > 0);
    assert.equal(ok(await req(owner, history + '?to=2001-01-01')).events.length, 0);
    for (const q of ['ownerId=' + owner.employee._id, 'organizationId=' + org._id, 'limit=101', 'from=2025-02-30', 'beforeSequence=3&snapshotThrough=9']) assert.equal((await req(owner, history + '?' + q)).status, 400);
  });
  await t.test('frozen cursor excludes concurrent new activity and detects changed reporting access', async () => {
    const page = ok(await req(owner, history + '?limit=2')),
      oldCount = await storage.HistoryEvent.countDocuments({
        goalId: g._id
      });
    await submit(100, {
      correctsId: second.id,
      comment: 'Second correction'
    });
    let cursor = page.nextCursor,
      seen = new Set(page.events.map(e => e.id));
    while (cursor) {
      const next = ok(await req(owner, history + '?limit=2&cursor=' + encodeURIComponent(cursor)));
      for (const e of next.events) {
        assert.ok(!seen.has(e.id));
        seen.add(e.id);
      }
      cursor = next.nextCursor;
    }
    assert.equal(seen.size, oldCount);
    const fresh = ok(await req(owner, history + '?limit=2'));
    await Employee.updateOne({
      _id: owner.employee._id
    }, {
      $set: {
        managerId: hr.employee._id
      }
    });
    assert.equal((await req(owner, history + '?limit=2&cursor=' + encodeURIComponent(fresh.nextCursor))).status, 409);
    await Employee.updateOne({
      _id: owner.employee._id
    }, {
      $set: {
        managerId: manager.employee._id
      }
    });
  });
  await t.test('history persistence failure rolls back all source state, counters and timestamps', async () => {
    const collections = await db.listCollections().toArray(),
      snapshot = {};
    for (const c of collections) snapshot[c.name] = await db.collection(c.name).find().sort({
      _id: 1
    }).toArray();
    const original = storage.HistoryEvent.create;
    const mock = t.mock.method(storage.HistoryEvent, 'create', async () => {
      throw Error('Injected Stage14 ledger failure');
    });
    try {
      const r = await req(owner, checkPath, {
        actual: 50,
        comment: 'Must roll back',
        evidenceLinks: [],
        ...(await rev())
      });
      assert.equal(r.status, 500);
    } finally {
      mock.mock.restore();
    }
    for (const c of collections) assert.deepEqual(await db.collection(c.name).find().sort({
      _id: 1
    }).toArray(), snapshot[c.name], c.name);
    assert.equal(storage.HistoryEvent.create, original);
  });
  await t.test('GET never migrates or writes; cross-organization access is denied', async () => {
    const before = await Goal.findById(g._id).lean(),
      count = await storage.HistoryEvent.countDocuments();
    ok(await req(owner, history));
    assert.deepEqual(await Goal.findById(g._id).lean(), before);
    assert.equal(await storage.HistoryEvent.countDocuments(), count);
    const foreign = await person('hr', {
      organizationId: new mongoose.Types.ObjectId()
    });
    assert.ok([403, 404].includes((await req(foreign, history)).status));
  });
  await t.test('old pending approver loses private history access when reporting assignment changes', async () => {
    const pending = await create();
    await req(owner, '/objectives/' + pending._id + '/key-results', {
      ...definition,
      expectedVersion: 1
    });
    const current = await Goal.findById(pending._id).lean();
    ok(await req(owner, '/objectives/' + pending._id + '/approval/submissions', {
      expectedVersion: current.version,
      expectedApprovalRevision: current.approvalRevision
    }));
    const p = '/objectives/' + pending._id + '/progress-history?category=approval';
    assert.equal(ok(await req(manager, p)).events.length, 1);
    await Employee.updateOne({
      _id: owner.employee._id
    }, {
      $set: {
        managerId: hr.employee._id
      }
    });
    assert.equal((await req(manager, p)).status, 404);
    await Employee.updateOne({
      _id: owner.employee._id
    }, {
      $set: {
        managerId: manager.employee._id
      }
    });
  });
  await t.test('aggregation, recursive parent progress, completion decisions, Plan closure and archive persist real event-time history', async () => {
    const p = await Plan.create({
      organizationId: org._id,
      name: 'Graph history',
      startDate: '2000-01-01',
      endDate: '2099-12-31',
      status: 'active',
      approvalRequired: true,
      version: 1,
      graceDays: 5,
      createdBy: hr.user._id
    });
    const rootId = ok(await req(hr, '/objectives', {
      mode: 'assign',
      scope: 'organization',
      ownerId: String(owner.employee._id),
      planId: String(p._id),
      title: 'Organization delivery'
    }), 201).id;
    const childId = ok(await req(owner, '/objectives', {
      mode: 'propose',
      scope: 'individual',
      parentId: rootId,
      planId: String(p._id),
      title: 'Aligned outcome'
    }), 201).id;
    const path = id => '/objectives/' + id;
    async function versions(id, completion = false) {
      const row = await Goal.findById(id).lean();
      return {
        expectedVersion: row.version,
        expectedApprovalRevision: row.approvalRevision,
        expectedCheckInRevision: row.checkInRevision,
        ...(completion ? {
          expectedCompletionRevision: row.completionRevision
        } : {})
      };
    }
    async function start(id) {
      let row = await Goal.findById(id).lean();
      ok(await req(owner, path(id) + '/approval/submissions', {
        expectedVersion: row.version,
        expectedApprovalRevision: row.approvalRevision
      }));
      row = await Goal.findById(id).lean();
      ok(await req(manager, path(id) + '/approval/submissions/' + row.currentSubmissionId + '/decision', {
        expectedVersion: row.version,
        expectedApprovalRevision: row.approvalRevision,
        decision: 'approve',
        confirmed: true
      }));
      row = await Goal.findById(id).lean();
      ok(await req(owner, path(id) + '/activate', {
        expectedVersion: row.version,
        expectedApprovalRevision: row.approvalRevision
      }));
    }
    ok(await req(owner, path(childId) + '/key-results', {
      ...definition,
      expectedVersion: 1
    }), 201);
    const childKey = await Key.findOne({
      goalId: childId
    }).lean();
    await start(childId);
    ok(await req(hr, path(rootId) + '/aggregation', {
      ...(await versions(rootId)),
      configuration: {
        mode: 'children_only',
        ownShareBps: 0,
        childShareBps: 10000,
        children: [{
          goalId: childId,
          weightBps: 10000
        }]
      },
      reason: 'Select actual direct child',
      confirmed: true
    }, 'PUT'));
    await start(rootId);

    // Fail the affected parent's ledger after the child source and child ledger insert.
    // The whole recursive business operation must roll back, not just its root event.
    const snapshotCollections = await db.listCollections().toArray(),
      beforeFailure = {};
    for (const c of snapshotCollections) beforeFailure[c.name] = await db.collection(c.name).find().sort({
      _id: 1
    }).toArray();
    const historyCreate = storage.HistoryEvent.create.bind(storage.HistoryEvent);
    const parentFailure = t.mock.method(storage.HistoryEvent, 'create', async (rows, options) => {
      if (rows[0].type === 'progress_recalculated') throw Error('Injected parent ledger failure');
      return historyCreate(rows, options);
    });
    try {
      const failed = await req(owner, path(childId) + '/key-results/' + childKey._id + '/check-ins', {
        ...(await versions(childId)),
        actual: 30,
        comment: 'Parent ledger must roll back',
        evidenceLinks: []
      });
      assert.equal(failed.status, 500);
    } finally {
      parentFailure.mock.restore();
    }
    for (const c of snapshotCollections) assert.deepEqual(await db.collection(c.name).find().sort({
      _id: 1
    }).toArray(), beforeFailure[c.name], c.name);
    let last;
    for (const actual of [50, 100]) {
      last = ok(await req(owner, path(childId) + '/key-results/' + childKey._id + '/check-ins', {
        ...(await versions(childId)),
        actual,
        comment: 'Private child detail',
        evidenceLinks: ['https://example.test/private-child'],
        ...(last ? {
          correctsId: last.id
        } : {})
      }), 201).record;
      ok(await req(manager, path(childId) + '/key-results/' + childKey._id + '/check-ins/' + last.id + '/decision', {
        ...(await versions(childId)),
        expectedSequence: last.sequence,
        decision: 'accepted',
        reason: '',
        confirmed: true
      }));
    }
    const parentEvents = await storage.HistoryEvent.find({
        goalId: rootId
      }).lean(),
      rollups = parentEvents.filter(e => e.type === 'progress_recalculated');
    assert.ok(parentEvents.some(e => e.type === 'aggregation_changed'));
    assert.ok(rollups.length >= 2);
    assert.equal(rollups.at(-1).progress.after.reported, 100);
    assert.equal(rollups.at(-1).progress.after.verified, 100);
    assert.ok(rollups.every(e => !e.measurement && !e.reason && e.evidenceLinks.length === 0));
    const parentPublic = ok(await req(owner, path(rootId) + '/progress-history?category=aggregation'));
    for (const e of parentPublic.events.filter(e => e.type === 'progress_recalculated')) {
      assert.equal(e.actorName, null);
      assert.equal(e.checkInRevision, null);
      assert.deepEqual(e.evidenceLinks, []);
    }
    async function requestCompletion(id) {
      return ok(await req(owner, path(id) + '/completion-requests', {
        ...(await versions(id, true)),
        reason: 'Ready for independent confirmation',
        confirmed: true
      }), 201);
    }
    async function decision(id, r, decision) {
      return ok(await req(manager, path(id) + '/completion-requests/' + r.requestId + '/decision', {
        ...(await versions(id, true)),
        decision,
        reason: 'Independent review',
        confirmed: true
      }));
    }
    const rejected = await requestCompletion(childId);
    await decision(childId, rejected, 'rejected');
    const accepted = await requestCompletion(childId);
    await decision(childId, accepted, 'confirmed');
    const rootRequest = await requestCompletion(rootId);
    await decision(rootId, rootRequest, 'confirmed');
    const childTypes = (await storage.HistoryEvent.find({
      goalId: childId
    }).lean()).map(e => e.type);
    assert.equal(childTypes.filter(x => x === 'completion_requested').length, 2);
    assert.equal(childTypes.filter(x => x === 'completion_rejected').length, 1);
    assert.equal(childTypes.filter(x => x === 'completion_confirmed').length, 1);
    const frozen = await Goal.findById(rootId).lean(),
      legacy = require('../src/modules/goals/services/goalservice');
    await legacy.updatePlan({
      id: String(hr.user._id)
    }, String(p._id), {
      status: 'closed'
    });
    await legacy.updatePlan({
      id: String(hr.user._id)
    }, String(p._id), {
      status: 'archived'
    });
    const after = await Goal.findById(rootId).lean();
    assert.equal(+after.updatedAt, +frozen.updatedAt);
    assert.equal(after.version, frozen.version);
    const final = ok(await req(owner, path(rootId) + '/progress-history'));
    assert.ok(final.events.some(e => e.type === 'plan_closed'));
    assert.ok(final.events.some(e => e.type === 'plan_archived'));
    assert.equal(final.coverage, 'complete');
  });
  await t.test('existing legacy cancellation is recorded without introducing a new cancellation endpoint', async () => {
    const p = await Plan.create({
      organizationId: org._id,
      name: 'Legacy cancellation',
      startDate: '2000-01-01',
      endDate: '2099-12-31',
      status: 'active',
      createdBy: hr.user._id
    });
    const legacy = await Goal.create({
      organizationId: org._id,
      planId: p._id,
      title: 'Historical legacy Goal',
      level: 'individual',
      ownerEmployeeId: hr.employee._id,
      createdBy: hr.user._id,
      status: 'draft',
      historySequence: 0,
      historyCoverage: 'unknown',
      historyInitializedAt: new Date()
    });
    await require('../src/modules/goals/services/goalservice').updateGoal({
      id: String(hr.user._id)
    }, String(legacy._id), {
      status: 'cancelled'
    });
    const events = await storage.HistoryEvent.find({
      goalId: legacy._id
    }).lean();
    assert.deepEqual(events.map(e => e.type), ['goal_cancelled']);
    assert.equal((await Goal.findById(legacy._id).lean()).historyCoverage, 'partial');
    assert.equal(events[0].workflow.from, 'draft');
  });
});
