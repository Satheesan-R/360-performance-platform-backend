'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose'),
  jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage12-isolated-integration-secret';
const app = require('../src/app'),
  records = require('../src/modules/goals/models/approval-records');
const audit = require('../src/modules/goals/models/aggregation-change'),
  verification = require('../src/modules/goals/models/verification-decision');
const integration = require('../src/modules/goals/services/progress-integration');
const {
  ownConfig
} = require('../src/modules/goals/services/aggregation-engine');
const {
  runMigration
} = require('../scripts/migrate-goal-aggregation');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'),
  Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'),
  Team: require('../src/modules/organization/models/team'),
  GoalPlan: require('../src/modules/goals/models/goalplan'),
  Goal: require('../src/modules/goals/models/goal'),
  KeyResult: require('../src/modules/goals/models/keyresult'),
  GoalCheckIn: require('../src/modules/goals/models/goalcheckin')
};
const {
  Organization,
  User,
  Employee,
  Department,
  Team,
  GoalPlan,
  Goal,
  KeyResult,
  GoalCheckIn
} = models;
const uri = process.env.GOALS_AGGREGATION_TEST_URI;
test('Stage 12 real Express/JWT/MongoDB configuration, recursive projections, authorization, migrations and transactions', {
  skip: !uri && 'Set GOALS_AGGREGATION_TEST_URI to a distinct empty replica-set *_test database'
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const [key, value] of Object.entries(process.env)) if (/^GOALS_.*_TEST_URI$/.test(key) && key !== 'GOALS_AGGREGATION_TEST_URI') assert.notEqual(value, uri);
  await mongoose.connect(uri, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 5000
  });
  await require('./fixtures/history-test-context').install(t);
  const hello = await mongoose.connection.db.admin().command({
    hello: 1
  });
  assert.ok(hello.setName || hello.msg === 'isdbgrid');
  let server,
    serial = 0;
  t.after(async () => {
    try {
      if (server) await new Promise(r => server.close(r));
      for (const {
        name
      } of await mongoose.connection.db.listCollections().toArray()) await mongoose.connection.db.collection(name).deleteMany({});
    } finally {
      await mongoose.disconnect();
    }
  });
  for (const {
    name
  } of await mongoose.connection.db.listCollections().toArray()) assert.equal(await mongoose.connection.db.collection(name).countDocuments(), 0, 'Refusing nonempty test database');
  for (const Model of Object.values(models)) {
    await Model.createCollection();
    await Model.createIndexes();
  }
  await records.provisionStorage();
  await verification.provisionStorage();
  await audit.provisionStorage();
  const org = await Organization.create({
    name: 'Aggregation isolated',
    code: 'S12',
    status: 'active',
    timezone: 'Asia/Colombo'
  });
  async function person(role = 'employee', extra = {}) {
    const employee = await Employee.create({
      organizationId: org._id,
      firstName: 'Stage12',
      lastName: String(++serial),
      employeeNumber: 'S12-' + serial,
      workEmail: 's12-' + serial + '@example.test',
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
      user: user._id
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
  const hr = await person('hr'),
    manager = await person('department_manager');
  const department = await Department.create({
    organizationId: org._id,
    name: 'Engineering',
    code: 'S12-D',
    headEmployeeId: manager.employee._id
  });
  const team = await Team.create({
    organizationId: org._id,
    name: 'Delivery',
    code: 'S12-T',
    departmentId: department._id,
    teamLeadEmployeeId: manager.employee._id
  });
  await Employee.updateOne({
    _id: manager.employee._id
  }, {
    departmentId: department._id,
    teamId: team._id
  });
  const owner = await person('employee', {
    departmentId: department._id,
    teamId: team._id,
    managerId: manager.employee._id
  });
  const peer = await person('employee', {
    departmentId: department._id,
    teamId: team._id,
    managerId: manager.employee._id
  });
  const foreign = await person('hr', {
    organizationId: new mongoose.Types.ObjectId()
  });
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  async function request(actor, route, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals' + route, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(actor ? {
          Authorization: 'Bearer ' + actor.token
        } : {})
      },
      ...(body === undefined ? {} : {
        body: JSON.stringify(body)
      })
    });
    return {
      status: response.status,
      body: await response.json(),
      cache: response.headers.get('cache-control')
    };
  }
  const ok = (response, status = 200) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body.data;
  };
  async function snapshot() {
    const out = {};
    for (const {
      name
    } of (await mongoose.connection.db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name))) out[name] = await mongoose.connection.db.collection(name).find().sort({
      _id: 1
    }).toArray();
    return out;
  }
  let baseline;
  t.beforeEach(async () => {
    baseline = await snapshot();
  });
  t.afterEach(async () => {
    t.mock.restoreAll();
    for (const {
      name
    } of await mongoose.connection.db.listCollections().toArray()) {
      const c = mongoose.connection.db.collection(name);
      await c.deleteMany({});
      if (baseline[name]?.length) await c.insertMany(baseline[name]);
    }
  });
  async function plan() {
    return GoalPlan.create({
      organizationId: org._id,
      name: 'Delivery ' + ++serial,
      startDate: '2000-01-01',
      endDate: '2099-12-31',
      status: 'active',
      createdBy: hr.user._id,
      approvalRequired: true,
      graceDays: 5,
      version: 1
    });
  }
  async function goal(p, scope = 'individual', parent = null, keys = 1, extra = {}, actor = owner) {
    const g = await Goal.create({
      organizationId: org._id,
      planId: p._id,
      title: 'Outcome ' + ++serial,
      description: 'Accountable result',
      level: scope,
      ownerEmployeeId: actor.employee._id,
      ...(scope === 'department' ? {
        departmentId: department._id
      } : {}),
      ...(scope === 'team' ? {
        teamId: team._id
      } : {}),
      parentGoalId: parent ? parent.g._id : null,
      standaloneReason: parent || scope === 'organization' ? undefined : 'Independent outcome',
      createdBy: hr.user._id,
      createdByEmployeeId: hr.employee._id,
      creationMode: 'assign',
      status: 'draft',
      approval: 'not_submitted',
      aggregationMode: 'own_key_results',
      aggregationConfig: ownConfig(),
      verificationIncomplete: true,
      version: 1,
      approvalRevision: 0,
      checkInRevision: 0,
      currentSubmissionId: null,
      approvedSubmissionId: null,
      approvedVersion: null,
      reportedProgress: 0,
      verifiedProgress: null,
      ...extra
    });
    const defs = [];
    for (let i = 0; i < keys; i++) defs.push(await KeyResult.create({
      organizationId: org._id,
      planId: p._id,
      goalId: g._id,
      title: 'Output ' + i,
      type: 'increase',
      startValue: 0,
      targetValue: 100,
      currentValue: 0,
      unit: 'items',
      evidenceRequired: false,
      checkInCount: 0,
      createdBy: hr.user._id
    }));
    return {
      g,
      key: defs[0],
      keys: defs,
      actor,
      p
    };
  }
  async function transition(f, action, actor = f.actor, extra = {}) {
    const g = await Goal.findById(f.g._id).lean(),
      paths = {
        submit: '/approval/submissions',
        decide: '/approval/submissions/' + g.currentSubmissionId + '/decision',
        activate: '/activate'
      };
    return request(actor, '/objectives/' + g._id + paths[action], {
      expectedVersion: g.version,
      expectedApprovalRevision: g.approvalRevision,
      ...extra
    });
  }
  async function activate(f) {
    ok(await transition(f, 'submit'));
    ok(await transition(f, 'decide', manager, {
      decision: 'approve',
      confirmed: true
    }));
    ok(await transition(f, 'activate'));
    return f;
  }
  const path = f => '/objectives/' + f.g._id + '/key-results/' + f.key._id + '/check-ins';
  async function submissionBody(f, actual) {
    const g = await Goal.findById(f.g._id).lean();
    return {
      actual,
      comment: 'Private measurement',
      evidenceLinks: [],
      expectedVersion: g.version,
      expectedApprovalRevision: g.approvalRevision,
      expectedCheckInRevision: g.checkInRevision
    };
  }
  async function submit(f, actual) {
    return ok(await request(f.actor, path(f), await submissionBody(f, actual)), 201).record;
  }
  async function decisionBody(f, r, decision = 'accepted') {
    const g = await Goal.findById(f.g._id).lean();
    return {
      decision,
      reason: decision === 'rejected' ? 'Evidence rejected' : '',
      confirmed: true,
      expectedVersion: g.version,
      expectedApprovalRevision: g.approvalRevision,
      expectedCheckInRevision: g.checkInRevision,
      expectedSequence: r.sequence
    };
  }
  async function decide(f, r, decision = 'accepted') {
    return request(manager, path(f) + '/' + r.id + '/decision', await decisionBody(f, r, decision));
  }
  function children(...pairs) {
    return {
      mode: 'children_only',
      ownShareBps: 0,
      childShareBps: 10000,
      children: pairs.map(([f, weightBps]) => ({
        goalId: String(f.g._id),
        weightBps
      }))
    };
  }
  async function configBody(f, configuration) {
    const g = await Goal.findById(f.g._id).lean();
    return {
      configuration,
      reason: 'Explicit contribution',
      confirmed: true,
      expectedVersion: g.version,
      expectedApprovalRevision: g.approvalRevision,
      expectedCheckInRevision: g.checkInRevision
    };
  }
  const configPath = f => '/objectives/' + f.g._id + '/aggregation';
  async function configure(f, c, actor = hr) {
    return ok(await request(actor, configPath(f), await configBody(f, c), 'PUT'));
  }
  async function measured(f, accepted, pending) {
    const r = await submit(f, accepted);
    ok(await decide(f, r));
    if (pending !== undefined) await submit(f, pending);
  }
  const close = (x, y) => assert.ok(Math.abs(x - y) < 1e-9, x + ' != ' + y);
  async function hierarchy() {
    const p = await plan(),
      root = await goal(p, 'organization', null, 0),
      dep = await goal(p, 'department', root);
    const a = await activate(await goal(p, 'team', dep)),
      b = await activate(await goal(p, 'team', dep));
    await measured(a, 60, 80);
    await measured(b, 40, 50);
    await configure(dep, {
      ...children([a, 6000], [b, 4000]),
      mode: 'blended',
      ownShareBps: 4000,
      childShareBps: 6000
    });
    await activate(dep);
    await measured(dep, 60, 80);
    await configure(root, children([dep, 10000]));
    await activate(root);
    return {
      p,
      root,
      dep,
      a,
      b
    };
  }
  await t.test('authenticated view resolves actual identity and rejects unknown Goals without leaking graph', async () => {
    const f = await goal(await plan(), 'department');
    const view = await request(hr, configPath(f));
    ok(view);
    assert.equal(view.cache, 'private, no-store');
    assert.equal(view.body.data.canConfigure, true);
    assert.equal(view.body.data.current.mode, 'own_key_results');
    assert.equal(view.body.data.currentProgress.verified, null);
    assert.equal((await request(null, configPath(f))).status, 401);
    assert.equal((await request(foreign, configPath(f))).status, 403);
    const peerView = ok(await request(peer, configPath(f)));
    assert.equal(peerView.canConfigure, false);
    assert.equal((await request(hr, '/objectives/' + new mongoose.Types.ObjectId() + '/aggregation')).status, 404);
  });
  await t.test('draft configuration saves exact weights and revisions with immutable audit; duplicates and stale clicks reject', async () => {
    const p = await plan(),
      f = await goal(p, 'department'),
      a = await activate(await goal(p, 'individual', f)),
      b = await activate(await goal(p, 'team', f));
    const c = children([a, 6000], [b, 4000]),
      body = await configBody(f, c);
    for (const patch of [{
      confirmed: false
    }, {
      reason: ' '
    }, {
      ownerId: String(peer.employee._id)
    }, {
      configuration: {
        ...c,
        children: [{
          goalId: String(a.g._id),
          weightBps: 9999
        }]
      }
    }, {
      configuration: {
        ...c,
        children: [{
          goalId: String(a.g._id),
          weightBps: 6000
        }, {
          goalId: String(a.g._id),
          weightBps: 4000
        }]
      }
    }]) assert.equal((await request(hr, configPath(f), {
      ...body,
      ...patch
    }, 'PUT')).status, 400);
    const pair = await Promise.all([request(hr, configPath(f), body, 'PUT'), request(hr, configPath(f), body, 'PUT')]);
    assert.deepEqual(pair.map(x => x.status).sort(), [200, 409]);
    const stored = await Goal.findById(f.g._id).lean();
    assert.equal(stored.version, 2);
    assert.equal(stored.approvalRevision, 0);
    assert.equal(stored.checkInRevision, 0);
    assert.equal(stored.approval, 'not_submitted');
    assert.equal(stored.approvedSubmissionId, null);
    assert.equal(await audit.AggregationChange.countDocuments({
      goalId: f.g._id
    }), 1);
    const record = await audit.AggregationChange.findOne({
      goalId: f.g._id
    }).lean();
    assert.deepEqual(record.previous, ownConfig());
    assert.deepEqual(record.proposed, c);
    assert.equal(String(record.actorEmployeeId), String(hr.employee._id));
    await assert.rejects(audit.AggregationChange.updateOne({
      _id: record._id
    }, {
      reason: 'changed'
    }), /insert-only/);
    assert.equal((await request(hr, configPath(f), await configBody(f, c), 'PUT')).body.code, 'NO_CHANGE');
    await activate(f);
    assert.equal((await request(hr, configPath(f), await configBody(f, ownConfig()), 'PUT')).status, 409);
    const s = await records.Submission.findOne({
      goalId: f.g._id
    }).lean();
    assert.equal(s.snapshot.snapshotVersion, 2);
    assert.deepEqual(s.snapshot.aggregationConfig, c);
  });
  await t.test('children-only activation requires exact independent approval and no own KRs', async () => {
    const p = await plan(),
      f = await goal(p, 'department', null, 0),
      a = await activate(await goal(p, 'individual', f));
    await measured(a, 75);
    await configure(f, children([a, 10000]));
    assert.equal((await transition(f, 'activate')).status, 409);
    ok(await transition(f, 'submit'));
    assert.equal((await transition(f, 'decide', owner, {
      decision: 'approve',
      confirmed: true
    })).status, 403);
    ok(await transition(f, 'decide', manager, {
      decision: 'approve',
      confirmed: true
    }));
    ok(await transition(f, 'activate'));
    const stored = await Goal.findById(f.g._id).lean();
    assert.equal(stored.reportedProgress, 75);
    assert.equal(stored.verifiedProgress, 75);
    assert.equal(await KeyResult.countDocuments({
      goalId: f.g._id
    }), 0);
    const workspace = ok(await request(owner, '/check-ins')).goals.find(g => g.id === String(f.g._id));
    assert.equal(workspace.canCheckIn, false);
  });
  await t.test('recursive blended progress uses own histories, separate channels and no alignment-only contribution', async () => {
    const {
      p,
      root,
      dep,
      a
    } = await hierarchy();
    for (const f of [root, dep]) {
      const g = await Goal.findById(f.g._id).lean();
      close(g.reportedProgress, 72.8);
      close(g.verifiedProgress, 55.2);
      assert.equal(g.verificationIncomplete, true);
    }
    const parentBefore = await Goal.findById(root.g._id).lean();
    const unselected = await activate(await goal(p, 'individual', root));
    await measured(unselected, 100);
    const after = await Goal.findById(root.g._id).lean();
    assert.equal(after.reportedProgress, parentBefore.reportedProgress);
    assert.equal(after.checkInRevision, 0);
    const history = await GoalCheckIn.findOne({
      goalId: a.g._id,
      sequence: 2
    }).lean();
    ok(await decide(a, {
      id: String(history._id),
      sequence: 2
    }, 'rejected'));
    close((await Goal.findById(root.g._id)).reportedProgress, 65.6);
    close((await Goal.findById(root.g._id)).verifiedProgress, 55.2);
    const view = ok(await request(hr, configPath(dep)));
    close(view.ownProgress.reported, 80);
    close(view.currentProgress.reported, 65.6);
    for (const route of ['/objectives/' + root.g._id, '/my-goals?search=' + encodeURIComponent(root.g.title), '/objectives?search=' + encodeURIComponent(root.g.title), '/alignment?planId=' + p._id, '/overview']) {
      const data = ok(await request(owner, route));
      const row = data.id ? data : (data.goals || data.objectives).find(g => g.id === String(root.g._id));
      close(row.reportedProgress, 65.6);
      close(row.verifiedProgress, 55.2);
      assert.equal(row.verificationIncomplete, true);
      assert.equal(JSON.stringify(data).includes('Private measurement'), false);
    }
    assert.equal((await Goal.findById(dep.g._id)).checkInRevision, 3);
  });
  await t.test('latest accepted submission sequence wins over later decision time', async () => {
    const f = await activate(await goal(await plan())),
      first = await submit(f, 80),
      second = await submit(f, 60);
    ok(await decide(f, second));
    ok(await decide(f, first));
    assert.equal((await Goal.findById(f.g._id)).verifiedProgress, 60);
  });
  await t.test('unauthorized, cross-Plan, cross-organization and non-direct contributors cannot be selected', async () => {
    const p = await plan(),
      f = await goal(p, 'department'),
      a = await activate(await goal(p, 'individual', f, 1, {}, peer));
    const c = children([a, 10000]);
    assert.equal((await request(owner, configPath(f), await configBody(f, c), 'PUT')).status, 403);
    await configure(f, c);
    const hidden = await request(owner, configPath(f));
    assert.equal(hidden.status, 403);
    assert.equal(JSON.stringify(hidden.body).includes(String(a.g._id)), false);
    const other = await activate(await goal(await plan()));
    assert.equal((await request(hr, configPath(f), await configBody(f, children([other, 10000])), 'PUT')).status, 403);
    await Goal.collection.updateOne({
      _id: a.g._id
    }, {
      $set: {
        organizationId: new mongoose.Types.ObjectId()
      }
    });
    assert.equal((await request(hr, configPath(f))).status, 409);
  });
  await t.test('parent projection failure rolls back actual measurement, KR, Goal, ancestors and Plan guard', async () => {
    const {
        root,
        a
      } = await hierarchy(),
      before = await snapshot(),
      original = Goal.updateOne;
    const mock = t.mock.method(Goal, 'updateOne', function (filter, ...args) {
      if (String(filter._id) === String(root.g._id)) throw new Error('Injected ancestor persistence failure');
      return original.call(this, filter, ...args);
    });
    const r = await request(owner, path(a), await submissionBody(a, 90));
    mock.mock.restore();
    assert.equal(r.status, 500);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('audit insertion failure rolls back configuration and all authorization locks', async () => {
    const p = await plan(),
      f = await goal(p, 'department'),
      a = await activate(await goal(p, 'individual', f)),
      before = await snapshot();
    const mock = t.mock.method(audit.AggregationChange, 'create', async () => {
      throw new Error('Injected audit persistence failure');
    });
    const r = await request(hr, configPath(f), await configBody(f, children([a, 10000])), 'PUT');
    mock.mock.restore();
    assert.equal(r.status, 500);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('concurrent check-in and verification serialize revisions; independent children never lose parent updates', async () => {
    const {
        root,
        a,
        b
      } = await hierarchy(),
      pending = await GoalCheckIn.findOne({
        goalId: a.g._id,
        sequence: 2
      }).lean();
    const check = await submissionBody(a, 90),
      decision = await decisionBody(a, {
        sequence: 2
      });
    const r = await Promise.all([request(owner, path(a), check), request(manager, path(a) + '/' + pending._id + '/decision', decision)]);
    assert.equal(r.filter(x => [200, 201].includes(x.status)).length, 1);
    assert.equal(r.filter(x => x.status === 409).length, 1);
    const bodies = await Promise.all([submissionBody(a, 95), submissionBody(b, 35)]);
    const both = await Promise.all([request(owner, path(a), bodies[0]), request(owner, path(b), bodies[1])]);
    both.forEach(x => ok(x, 201));
    close((await Goal.findById(root.g._id)).reportedProgress, 74.6);
  });
  await t.test('completed affected ancestors and closed or archived Plans freeze every originating write', async () => {
    const {
      root,
      a,
      p
    } = await hierarchy();
    await Goal.updateOne({
      _id: root.g._id
    }, {
      status: 'completed'
    });
    const before = await snapshot();
    const r = await request(owner, path(a), await submissionBody(a, 99));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'FROZEN_CONTRIBUTOR');
    assert.deepEqual(await snapshot(), before);
    await Goal.updateOne({
      _id: root.g._id
    }, {
      status: 'active'
    });
    for (const status of ['closed', 'archived']) {
      await GoalPlan.updateOne({
        _id: p._id
      }, {
        status
      });
      assert.equal((await request(owner, path(a), await submissionBody(a, 99))).status, 409);
    }
  });
  await t.test('historical cancelled contributor retains exact weight, contributes zero and preserves its measurements', async () => {
    const {
        root,
        dep,
        a
      } = await hierarchy(),
      before = await GoalCheckIn.find({
        goalId: a.g._id
      }).lean();
    await mongoose.connection.transaction(async session => {
      await GoalPlan.updateOne({
        _id: a.p._id
      }, {
        $inc: {
          writeVersion: 1
        }
      }, {
        session
      });
      await Goal.updateOne({
        _id: a.g._id
      }, {
        status: 'cancelled'
      }, {
        session
      });
      await integration.recalculateAfterMutation({
        context: {
          planId: String(a.p._id),
          organizationId: String(org._id)
        },
        changedIds: [String(a.g._id)],
        session
      });
    });
    const g = await Goal.findById(root.g._id).lean();
    close(g.reportedProgress, 44);
    close(g.verifiedProgress, 33.6);
    assert.equal(g.verificationIncomplete, true);
    assert.equal((await Goal.findById(dep.g._id)).aggregationConfig.children.find(x => String(x.goalId) === String(a.g._id)).weightBps, 6000);
    assert.deepEqual(await GoalCheckIn.find({
      goalId: a.g._id
    }).lean(), before);
    const legacy = require('../src/modules/goals/services/goalservice');
    await assert.rejects(legacy.updateGoal({
      id: String(hr.user._id)
    }, String(a.g._id), {
      status: 'cancelled'
    }), /approved workflow/);
  });
  await t.test('malformed graph blocks writes without partial commits or arbitrary ancestor retrieval', async () => {
    const {
      root,
      a
    } = await hierarchy();
    await Goal.collection.updateOne({
      _id: root.g._id
    }, {
      $set: {
        parentGoalId: a.g._id
      }
    });
    const before = await snapshot();
    assert.equal((await request(owner, path(a), await submissionBody(a, 90))).status, 409);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('complete graph limit rejects 2001 Goals with no truncated success', async () => {
    const p = await plan(),
      f = await goal(p, 'department'),
      template = await Goal.findById(f.g._id).lean();
    delete template._id;
    const docs = Array.from({
      length: 2000
    }, () => ({
      ...template,
      _id: new mongoose.Types.ObjectId(),
      title: 'Bounded ' + ++serial
    }));
    await Goal.collection.insertMany(docs);
    const r = await request(hr, configPath(f));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'SIZE_LIMIT');
    assert.equal(r.body.data, undefined);
  });
  await t.test('dry-run migration is read-only and explicit own-KR initialization preserves historical V1 hashes', async () => {
    const f = await activate(await goal(await plan(), 'individual', null, 1, {
      aggregationConfig: undefined,
      verificationIncomplete: undefined
    }));
    await measured(f, 70);
    const before = await snapshot(),
      submissions = await records.Submission.find().lean();
    const dry = await runMigration({
      organizationId: org._id
    });
    assert.ok(dry.classifications.eligible);
    assert.deepEqual(await snapshot(), before);
    const applied = await runMigration({
      organizationId: org._id,
      apply: true
    });
    assert.equal(applied.initialized, 1);
    assert.deepEqual(await records.Submission.find().lean(), submissions);
    assert.equal((await Goal.findById(f.g._id)).version, 1);
    const next = await submit(f, 90);
    assert.ok(next.id);
  });
  await t.test('missing audit uniqueness fails closed and uncertain post-commit receipt never replays configuration', async () => {
    const p = await plan(),
      f = await goal(p, 'department'),
      a = await activate(await goal(p, 'individual', f)),
      c = children([a, 10000]);
    const index = (await audit.AggregationChange.collection.listIndexes().toArray()).find(i => i.unique);
    await audit.AggregationChange.collection.dropIndex(index.name);
    try {
      assert.equal((await request(hr, configPath(f), await configBody(f, c), 'PUT')).status, 503);
    } finally {
      await audit.AggregationChange.collection.createIndex({
        goalId: 1,
        toVersion: 1
      }, {
        unique: true
      });
    }
    const original = mongoose.connection.transaction;
    const mock = t.mock.method(mongoose.connection, 'transaction', async function (...args) {
      const out = await original.apply(this, args);
      const e = new Error('Lost receipt');
      e.hasErrorLabel = label => label === 'UnknownTransactionCommitResult';
      throw e;
    });
    const r = await request(hr, configPath(f), await configBody(f, c), 'PUT');
    mock.mock.restore();
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'UNCERTAIN_WRITE');
    assert.equal(await audit.AggregationChange.countDocuments({
      goalId: f.g._id
    }), 1);
    assert.equal((await Goal.findById(f.g._id)).version, 2);
  });
  await t.test('guarded cancellation and Plan closure serialize; closure-first cancellation rolls back', async () => {
    const {
        p,
        a,
        root
      } = await hierarchy(),
      legacy = require('../src/modules/goals/services/goalservice');
    let closing,
      closed = false;
    await mongoose.connection.transaction(async session => {
      await GoalPlan.updateOne({
        _id: p._id
      }, {
        $inc: {
          writeVersion: 1
        }
      }, {
        session
      });
      await Goal.updateOne({
        _id: a.g._id
      }, {
        status: 'cancelled'
      }, {
        session
      });
      closing = legacy.updatePlan({
        id: String(hr.user._id)
      }, String(p._id), {
        status: 'closed'
      }).then(() => {
        closed = true;
      });
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(closed, false);
      await integration.recalculateAfterMutation({
        context: {
          planId: String(p._id),
          organizationId: String(org._id)
        },
        changedIds: [String(a.g._id)],
        session
      });
    });
    await closing;
    assert.equal((await GoalPlan.findById(p._id)).status, 'closed');
    close((await Goal.findById(root.g._id)).reportedProgress, 44);
    const before = await snapshot();
    await assert.rejects(mongoose.connection.transaction(async session => {
      await GoalPlan.updateOne({
        _id: p._id
      }, {
        $inc: {
          writeVersion: 1
        }
      }, {
        session
      });
      await Goal.updateOne({
        _id: a.g._id
      }, {
        status: 'active'
      }, {
        session
      });
      await integration.recalculateAfterMutation({
        context: {
          planId: String(p._id),
          organizationId: String(org._id)
        },
        changedIds: [String(a.g._id)],
        session
      });
    }), {
      code: 'LOCKED'
    });
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('HTTP body limit rejects oversized configurations explicitly without truncating', async () => {
    const f = await goal(await plan(), 'department'),
      configuration = {
        mode: 'children_only',
        ownShareBps: 0,
        childShareBps: 10000,
        children: Array.from({
          length: 400
        }, () => ({
          goalId: String(new mongoose.Types.ObjectId()),
          weightBps: 25
        }))
      };
    const before = await snapshot(),
      r = await request(hr, configPath(f), await configBody(f, configuration), 'PUT');
    assert.equal(r.status, 413);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('approval binds exact weights and cannot activate a tampered configuration at the same business version', async () => {
    const p = await plan(),
      f = await goal(p, 'department', null, 0),
      a = await activate(await goal(p, 'individual', f)),
      b = await activate(await goal(p, 'team', f));
    await configure(f, children([a, 5000], [b, 5000]));
    ok(await transition(f, 'submit'));
    assert.equal((await request(hr, configPath(f), await configBody(f, ownConfig()), 'PUT')).status, 409);
    ok(await transition(f, 'decide', manager, {
      decision: 'approve',
      confirmed: true
    }));
    assert.equal((await request(hr, configPath(f), await configBody(f, ownConfig()), 'PUT')).status, 409);
    const before = await records.Submission.find({
      goalId: f.g._id
    }).lean();
    await Goal.collection.updateOne({
      _id: f.g._id
    }, {
      $set: {
        'aggregationConfig.children.0.weightBps': 6000,
        'aggregationConfig.children.1.weightBps': 4000
      }
    });
    const r = await transition(f, 'activate');
    assert.equal(r.status, 409);
    assert.equal((await Goal.findById(f.g._id)).status, 'draft');
    assert.deepEqual(await records.Submission.find({
      goalId: f.g._id
    }).lean(), before);
  });
  await t.test('accepted zero remains verified while a newer pending value sets incomplete verification', async () => {
    const f = await activate(await goal(await plan()));
    await measured(f, 0, 20);
    const g = await Goal.findById(f.g._id).lean();
    assert.equal(g.verifiedProgress, 0);
    assert.equal(g.verificationStatus, 'verified');
    assert.equal(g.verificationIncomplete, true);
    const data = ok(await request(owner, '/objectives/' + f.g._id));
    assert.equal(data.verifiedProgress, 0);
    assert.equal(data.verificationStatus, 'verified');
    assert.equal(data.verificationIncomplete, true);
  });
});
