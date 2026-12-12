'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose'),
  jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage13-isolated-integration-secret';
const app = require('../src/app'),
  records = require('../src/modules/goals/models/approval-records');
const audit = require('../src/modules/goals/models/aggregation-change'),
  verification = require('../src/modules/goals/models/verification-decision');
const completionRecords = require('../src/modules/goals/models/completion-records');
const completionContext = require('../src/modules/goals/services/completion-context');
const completionMigration = require('../scripts/migrate-goal-completion');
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
const uri = process.env.GOALS_COMPLETION_TEST_URI;
test('Stage 13 real Express/JWT/MongoDB completion proof, authorization, immutable records and guarded concurrency', {
  skip: !uri && 'Set GOALS_COMPLETION_TEST_URI to a distinct empty replica-set *_test database'
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const [key, value] of Object.entries(process.env)) if (/^GOALS_.*_TEST_URI$/.test(key) && key !== 'GOALS_COMPLETION_TEST_URI') assert.notEqual(value, uri);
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
  await completionRecords.provisionStorage();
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
      completionRevision: 0,
      currentCompletionRequestId: null,
      confirmedCompletionId: null,
      completedAt: null,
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
    ok(await transition(f, 'decide', f.reviewer || manager, {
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
    return request(f.reviewer || manager, path(f) + '/' + r.id + '/decision', await decisionBody(f, r, decision));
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
  const completionPath = f => '/objectives/' + f.g._id + '/completion-requests';
  async function completionBody(f, patch = {}) {
    const g = await Goal.findById(f.g._id).lean();
    return {
      expectedVersion: g.version,
      expectedApprovalRevision: g.approvalRevision,
      expectedCheckInRevision: g.checkInRevision,
      expectedCompletionRevision: g.completionRevision,
      reason: 'Targets independently verified',
      confirmed: true,
      ...patch
    };
  }
  async function requestCompletion(f, patch = {}) {
    return request(f.actor, completionPath(f), await completionBody(f, patch));
  }
  async function completionDecision(f, r, decision = 'confirmed', actor = f.reviewer || manager, patch = {}) {
    return request(actor, completionPath(f) + '/' + r.requestId + '/decision', await completionBody(f, {
      decision,
      reason: decision === 'rejected' ? 'Further review required' : 'Reviewed complete evidence',
      ...patch
    }));
  }
  async function complete(f) {
    const r = ok(await requestCompletion(f), 201);
    ok(await completionDecision(f, r));
    return r;
  }
  async function ready(accepted = 100, extra = {}) {
    const f = await activate(await goal(await plan(), 'individual', null, 1, extra));
    await measured(f, accepted);
    return f;
  }
  async function aggregate(mode = 'children_only', ownKeys = mode === 'blended' ? 1 : 0) {
    const p = await plan(),
      parent = await goal(p, 'department', null, ownKeys),
      child = await activate(await goal(p, 'individual', parent));
    await measured(child, 100);
    await configure(parent, mode === 'blended' ? {
      ...children([child, 10000]),
      mode,
      ownShareBps: 4000,
      childShareBps: 6000
    } : children([child, 10000]));
    await activate(parent);
    return {
      p,
      parent,
      child
    };
  }
  await t.test('owner request preserves active lifecycle and independent confirmation atomically freezes verified progress', async () => {
    const f = await ready(),
      before = await Goal.findById(f.g._id).lean();
    const r = ok(await requestCompletion(f), 201),
      pending = await Goal.findById(f.g._id).lean();
    assert.equal(pending.status, 'active');
    assert.equal(pending.completionRevision, 1);
    assert.equal(pending.version, before.version);
    assert.equal(String(pending.currentCompletionRequestId), r.requestId);
    assert.equal(pending.confirmedCompletionId, null);
    const saved = await completionRecords.CompletionRequest.findById(r.requestId).lean();
    assert.notEqual(String(saved.ownerEmployeeId), String(saved.ownerUserId));
    assert.equal(saved.fingerprint, completionContext.hash(saved.snapshot));
    assert.equal(String(saved.approverEmployeeId), String(manager.employee._id));
    const workspace = await request(manager, '/completion-requests');
    ok(workspace);
    assert.equal(workspace.cache, 'private, no-store');
    const review = workspace.body.data.requests.find(x => x.id === r.requestId);
    assert.equal(review.canConfirm, true);
    assert.equal(review.current.completionRevision, 1);
    assert.equal(JSON.stringify(workspace.body).includes('fingerprint'), false);
    assert.equal(JSON.stringify(workspace.body).includes('Private measurement'), false);
    ok(await completionDecision(f, r));
    const g = await Goal.findById(f.g._id).lean();
    assert.equal(g.status, 'completed');
    assert.equal(g.completionRevision, 2);
    assert.equal(g.currentCompletionRequestId, null);
    assert.equal(String(g.confirmedCompletionId), r.requestId);
    assert.ok(g.completedAt instanceof Date);
    for (const key of ['version', 'approvalRevision', 'checkInRevision']) assert.equal(g[key], before[key]);
    assert.deepEqual(await completionRecords.CompletionRequest.findById(r.requestId).lean(), saved);
    assert.equal(await completionRecords.CompletionDecision.countDocuments({
      requestId: r.requestId
    }), 1);
    assert.equal(await completionRecords.CompletionEvent.countDocuments({
      goalId: g._id
    }), 2);
    const history = ok(await request(owner, '/completion-requests')).requests.find(x => x.id === r.requestId);
    assert.equal(history.status, 'confirmed');
    assert.equal(history.stale, false);
    assert.equal(history.canConfirm, false);
    const mine = ok(await request(owner, '/my-goals'));
    assert.equal(mine.summary.completed, 1);
    assert.equal(mine.summary.active, 0);
    assert.equal(ok(await request(owner, '/overview')).summary.myActiveGoals, 0);
  });
  await t.test('actual accountable ownership, organization, independent superior and current authority govern writes', async () => {
    const f = await ready();
    assert.equal((await request(null, completionPath(f), await completionBody(f))).status, 401);
    for (const actor of [peer, foreign]) assert.ok([403, 404].includes((await request(actor, completionPath(f), await completionBody(f))).status));
    assert.equal((await request(hr, completionPath(f), await completionBody(f))).status, 403);
    const r = ok(await requestCompletion(f), 201);
    assert.equal((await completionDecision(f, r, 'confirmed', owner)).status, 403);
    assert.equal((await completionDecision(f, r, 'confirmed', hr)).status, 403);
    assert.equal(ok(await request(hr, '/completion-requests')).requests.length, 0);
    await Employee.updateOne({
      _id: owner.employee._id
    }, {
      managerId: hr.employee._id
    });
    assert.equal((await completionDecision(f, r, 'confirmed', manager)).status, 403);
    assert.equal((await completionDecision(f, r, 'confirmed', hr)).status, 403);
    await Employee.updateOne({
      _id: owner.employee._id
    }, {
      managerId: manager.employee._id
    });
    await User.updateOne({
      _id: manager.user._id
    }, {
      status: 'disabled'
    });
    assert.equal((await completionDecision(f, r)).status, 401);
  });
  await t.test('missing or self reporting superior blocks requests without an automatic HR alternative', async () => {
    const f = await ready();
    for (const managerId of [null, owner.employee._id]) {
      await Employee.updateOne({
        _id: owner.employee._id
      }, {
        managerId
      });
      const r = await requestCompletion(f);
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'NO_APPROVER');
    }
    assert.equal(await completionRecords.CompletionRequest.countDocuments(), 0);
  });
  await t.test('raw increase, decrease and milestone thresholds reject rounded or unverified baseline achievement', async () => {
    for (const [type, baseline, target, bad, good] of [['increase', 0, 100, 99.9999, 100], ['decrease', 20, 5, 5.000001, 5], ['milestone', 0, 1, 0, 1]]) {
      const f = await goal(await plan());
      await KeyResult.updateOne({
        _id: f.key._id
      }, {
        type,
        startValue: baseline,
        targetValue: target,
        currentValue: baseline,
        unit: type === 'milestone' ? 'completion' : 'items'
      });
      await activate(f);
      assert.equal((await requestCompletion(f)).status, 409);
      await measured(f, bad);
      assert.equal((await requestCompletion(f)).status, 409, type);
      await measured(f, good);
      await complete(f);
    }
  });
  await t.test('all pending verification including older records blocks completion, while rejected latest fallback is preserved', async () => {
    const f = await activate(await goal(await plan())),
      first = await submit(f, 100),
      second = await submit(f, 100);
    ok(await decide(f, second));
    assert.equal((await Goal.findById(f.g._id)).verifiedProgress, 100);
    assert.equal((await requestCompletion(f)).status, 409);
    ok(await decide(f, first, 'rejected'));
    const third = await submit(f, 30);
    ok(await decide(f, third, 'rejected'));
    const g = await Goal.findById(f.g._id).lean();
    assert.equal(g.reportedProgress, 100);
    assert.equal(g.verifiedProgress, 100);
    const old = await GoalCheckIn.findById(second.id).lean();
    await complete(f);
    assert.deepEqual(await GoalCheckIn.findById(second.id).lean(), old);
  });
  await t.test('children-only requires independently completed selected children and can omit own KRs', async () => {
    const {
      parent,
      child
    } = await aggregate();
    assert.equal((await requestCompletion(parent)).status, 409);
    await complete(child);
    await complete(parent);
    assert.equal(await KeyResult.countDocuments({
      goalId: parent.g._id
    }), 0);
    assert.equal((await Goal.findById(parent.g._id)).status, 'completed');
  });
  await t.test('blended completion requires both own targets and recursively confirmed contributors', async () => {
    const {
      parent,
      child
    } = await aggregate('blended');
    await complete(child);
    assert.equal((await requestCompletion(parent)).status, 409);
    await measured(parent, 100);
    await complete(parent);
  });
  await t.test('unselected aligned children never contribute to completion eligibility', async () => {
    const p = await plan(),
      parent = await activate(await goal(p, 'department')),
      ignored = await goal(p, 'individual', parent);
    await measured(parent, 100);
    await complete(parent);
    assert.equal((await Goal.findById(ignored.g._id)).status, 'draft');
  });
  await t.test('cancelled selected contributor retains its assigned weight and blocks completion', async () => {
    const {
      parent,
      child
    } = await aggregate();
    await mongoose.connection.transaction(async session => {
      await GoalPlan.updateOne({
        _id: parent.p._id
      }, {
        $inc: {
          writeVersion: 1
        }
      }, {
        session
      });
      await Goal.updateOne({
        _id: child.g._id
      }, {
        status: 'cancelled'
      }, {
        session
      });
      await integration.recalculateAfterMutation({
        context: {
          planId: String(parent.p._id),
          organizationId: String(org._id)
        },
        changedIds: [String(child.g._id)],
        session
      });
    });
    assert.equal((await requestCompletion(parent)).status, 409);
    assert.equal((await Goal.findById(parent.g._id)).aggregationConfig.children[0].weightBps, 10000);
  });
  await t.test('pending request permits check-ins, makes confirmation stale, and can be rejected before resubmission', async () => {
    const f = await ready(),
      r = ok(await requestCompletion(f), 201),
      snapshot = await completionRecords.CompletionRequest.findById(r.requestId).lean();
    const newer = await submit(f, 110);
    const stale = await completionDecision(f, r);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'STALE_PROOF');
    const review = ok(await request(manager, '/completion-requests')).requests.find(x => x.id === r.requestId);
    assert.equal(review.stale, true);
    assert.equal(review.canConfirm, false);
    assert.equal(review.canDecide, true);
    assert.equal((await completionDecision(f, r, 'rejected', manager, {
      reason: ' '
    })).status, 400);
    ok(await completionDecision(f, r, 'rejected'));
    assert.equal((await Goal.findById(f.g._id)).status, 'active');
    assert.deepEqual(await completionRecords.CompletionRequest.findById(r.requestId).lean(), snapshot);
    ok(await decide(f, newer));
    const next = ok(await requestCompletion(f), 201);
    assert.notEqual(next.requestId, r.requestId);
    ok(await completionDecision(f, next));
    assert.equal((await Goal.findById(f.g._id)).completionRevision, 4);
  });
  await t.test('changed child proof invalidates a parent pending confirmation without rewriting its snapshot', async () => {
    const {
      parent,
      child
    } = await aggregate();
    await complete(child);
    const r = ok(await requestCompletion(parent), 201),
      before = await completionRecords.CompletionRequest.findById(r.requestId).lean();
    await Goal.updateOne({
      _id: child.g._id
    }, {
      $inc: {
        completionRevision: 1
      }
    });
    const result = await completionDecision(parent, r);
    assert.equal(result.status, 409);
    assert.deepEqual(await completionRecords.CompletionRequest.findById(r.requestId).lean(), before);
    ok(await completionDecision(parent, r, 'rejected'));
  });
  await t.test('restricted contributor evidence is redacted and blocks confirmation while allowing rejection', async () => {
    const alternative = await person('department_manager', {
      departmentId: department._id,
      teamId: team._id
    });
    await Employee.updateOne({
      _id: peer.employee._id
    }, {
      managerId: alternative.employee._id
    });
    await Employee.updateOne({
      _id: manager.employee._id
    }, {
      managerId: hr.employee._id
    });
    const p = await plan(),
      parent = await goal(p, 'department', null, 0, {}, manager),
      child = await goal(p, 'individual', parent, 1, {}, peer);
    child.reviewer = alternative;
    parent.reviewer = hr;
    await KeyResult.updateOne({
      _id: child.key._id
    }, {
      evidenceRequired: true
    });
    await activate(child);
    const submitted = ok(await request(peer, path(child), {
      ...(await submissionBody(child, 100)),
      evidenceLinks: ['https://example.test/restricted-completion-proof']
    }), 201).record;
    ok(await decide(child, submitted));
    await complete(child);
    await configure(parent, children([child, 10000]));
    await activate(parent);
    const r = ok(await requestCompletion(parent), 201),
      w = ok(await request(hr, '/completion-requests')),
      row = w.requests.find(x => x.id === r.requestId);
    assert.equal(row.canDecide, true);
    assert.equal(row.canConfirm, false);
    assert.equal(row.snapshot.restricted, true);
    assert.equal(JSON.stringify(row).includes('restricted-completion-proof'), false);
    assert.equal(JSON.stringify(row).includes(String(child.key._id)), false);
    assert.equal((await completionDecision(parent, r)).status, 403);
    ok(await completionDecision(parent, r, 'rejected'));
  });
  await t.test('duplicate owner requests and competing confirm/reject decisions commit once with database uniqueness', async () => {
    const f = await ready(),
      body = await completionBody(f),
      pair = await Promise.all([request(owner, completionPath(f), body), request(owner, completionPath(f), body)]);
    assert.deepEqual(pair.map(x => x.status).sort(), [201, 409]);
    const r = pair.find(x => x.status === 201).body.data;
    const current = await completionBody(f, {
        decision: 'confirmed'
      }),
      decisions = await Promise.all([request(manager, completionPath(f) + '/' + r.requestId + '/decision', current), request(manager, completionPath(f) + '/' + r.requestId + '/decision', {
        ...current,
        decision: 'rejected',
        reason: 'Reject exact request'
      })]);
    assert.deepEqual(decisions.map(x => x.status).sort(), [200, 409]);
    assert.equal(await completionRecords.CompletionDecision.countDocuments({
      requestId: r.requestId
    }), 1);
    assert.equal((await Goal.findById(f.g._id)).completionRevision, 2);
    const original = await completionRecords.CompletionRequest.findById(r.requestId).lean();
    await assert.rejects(completionRecords.CompletionRequest.collection.insertOne({
      ...original,
      _id: new mongoose.Types.ObjectId()
    }), {
      code: 11000
    });
    const decision = await completionRecords.CompletionDecision.findOne({
      requestId: r.requestId
    }).lean();
    await assert.rejects(completionRecords.CompletionDecision.collection.insertOne({
      ...decision,
      _id: new mongoose.Types.ObjectId()
    }), {
      code: 11000
    });
  });
  await t.test('actual concurrent check-in and confirmation cannot freeze an unreviewed measurement', async () => {
    const f = await ready(),
      r = ok(await requestCompletion(f), 201),
      check = await submissionBody(f, 110),
      confirm = await completionBody(f, {
        decision: 'confirmed'
      });
    const results = await Promise.all([request(owner, path(f), check), request(manager, completionPath(f) + '/' + r.requestId + '/decision', confirm)]);
    assert.equal(results.filter(x => [200, 201].includes(x.status)).length, 1);
    assert.equal(results.filter(x => x.status === 409).length, 1);
    const g = await Goal.findById(f.g._id).lean();
    assert.ok(g.status === 'completed' ? g.checkInRevision === 2 : g.checkInRevision === 3);
  });
  await t.test('ordinary Plan closure waits for pending completion resolution and races safely with requests', async () => {
    const legacy = require('../src/modules/goals/services/goalservice'),
      f = await ready(),
      r = ok(await requestCompletion(f), 201);
    await assert.rejects(legacy.updatePlan({
      id: String(hr.user._id)
    }, String(f.p._id), {
      status: 'closed'
    }), {
      code: 'PENDING_COMPLETION'
    });
    assert.equal((await GoalPlan.findById(f.p._id)).status, 'active');
    ok(await completionDecision(f, r, 'rejected'));
    await legacy.updatePlan({
      id: String(hr.user._id)
    }, String(f.p._id), {
      status: 'closed'
    });
    assert.equal((await requestCompletion(f)).status, 409);
    const second = await ready();
    const races = await Promise.allSettled([requestCompletion(second), legacy.updatePlan({
      id: String(hr.user._id)
    }, String(second.p._id), {
      status: 'closed'
    })]);
    const g = await Goal.findById(second.g._id).lean(),
      p = await GoalPlan.findById(second.p._id).lean();
    assert.ok(!(p.status === 'closed' && g.currentCompletionRequestId));
    assert.ok(races.some(x => x.status === 'fulfilled'));
  });
  await t.test('completion after the check-in window is allowed only while the Plan remains active', async () => {
    const f = await ready();
    await GoalPlan.updateOne({
      _id: f.p._id
    }, {
      endDate: '2001-01-01',
      graceDays: 0
    });
    assert.equal((await request(owner, path(f), await submissionBody(f, 110))).status, 409);
    await complete(f);
  });
  await t.test('audit failures roll back requests, confirmations, all projections, lifecycle, pointers and guard writes', async () => {
    const {
        child: f
      } = await aggregate(),
      before = await snapshot();
    let mock = t.mock.method(completionRecords.CompletionEvent, 'create', async () => {
      throw Error('Injected completion audit failure');
    });
    let response = await requestCompletion(f);
    mock.mock.restore();
    assert.equal(response.status, 500);
    assert.deepEqual(await snapshot(), before);
    const r = ok(await requestCompletion(f), 201),
      pending = await snapshot();
    mock = t.mock.method(completionRecords.CompletionEvent, 'create', async () => {
      throw Error('Injected completion decision audit failure');
    });
    response = await completionDecision(f, r);
    mock.mock.restore();
    assert.equal(response.status, 500);
    assert.deepEqual(await snapshot(), pending);
  });
  await t.test('recalculation runs before freeze and completed ancestors block the entire transition', async () => {
    const {
      parent,
      child
    } = await aggregate();
    await complete(child);
    await complete(parent);
    const before = await snapshot();
    await assert.rejects(mongoose.connection.transaction(async session => {
      await GoalPlan.updateOne({
        _id: parent.p._id
      }, {
        $inc: {
          writeVersion: 1
        }
      }, {
        session
      });
      await integration.recalculateAfterMutation({
        context: {
          planId: String(parent.p._id),
          organizationId: String(org._id)
        },
        changedIds: [String(child.g._id)],
        session
      });
    }), {
      code: 'FROZEN_CONTRIBUTOR'
    });
    assert.deepEqual(await snapshot(), before);
    const f = await ready(),
      r = ok(await requestCompletion(f), 201),
      original = integration.recalculateAfterMutation;
    let observed = false;
    const mock = t.mock.method(integration, 'recalculateAfterMutation', async args => {
      assert.equal((await Goal.findById(f.g._id).session(args.session).lean()).status, 'active');
      observed = true;
      return original(args);
    });
    ok(await completionDecision(f, r));
    mock.mock.restore();
    assert.equal(observed, true);
  });
  await t.test('completed Goals reject check-ins, verification, definition changes and all legacy completion/reopening bypasses', async () => {
    const f = await ready(),
      accepted = await GoalCheckIn.findOne({
        goalId: f.g._id
      }).lean();
    await complete(f);
    assert.equal((await request(owner, path(f), await submissionBody(f, 110))).status, 409);
    assert.equal((await decide(f, {
      id: String(accepted._id),
      sequence: accepted.sequence
    }, 'rejected')).status, 409);
    assert.equal((await request(hr, configPath(f), await configBody(f, ownConfig()), 'PUT')).status, 409);
    const legacy = require('../src/modules/goals/services/goalservice');
    await assert.rejects(legacy.updateGoal({
      id: String(hr.user._id)
    }, String(f.g._id), {
      status: 'active'
    }), {
      statusCode: 409
    });
    const old = await Goal.create({
      organizationId: org._id,
      planId: f.p._id,
      title: 'Legacy active',
      level: 'individual',
      ownerEmployeeId: owner.employee._id,
      status: 'active',
      createdBy: hr.user._id
    });
    await assert.rejects(legacy.updateGoal({
      id: String(hr.user._id)
    }, String(old._id), {
      status: 'completed'
    }), {
      statusCode: 409
    });
    assert.equal((await request(hr, '/goals/' + f.g._id, {
      status: 'completed'
    }, 'PATCH')).status, 404);
  });
  await t.test('strict input, all revisions, unknown IDs and immutable history are enforced', async () => {
    const f = await ready(),
      base = await completionBody(f);
    for (const patch of [{
      ownerId: String(peer.employee._id)
    }, {
      organizationId: String(org._id)
    }, {
      snapshot: []
    }, {
      progress: 100
    }, {
      confirmed: false
    }, {
      expectedCompletionRevision: '0'
    }, {
      reason: 'x'.repeat(1001)
    }, {
      expectedVersion: 0
    }, {
      reason: undefined
    }]) assert.equal((await request(owner, completionPath(f), {
      ...base,
      ...patch
    })).status, 400);
    for (const patch of [{
      expectedVersion: 2
    }, {
      expectedApprovalRevision: 2
    }, {
      expectedCheckInRevision: 0
    }, {
      expectedCompletionRevision: 1
    }]) assert.equal((await requestCompletion(f, patch)).status, 409);
    const r = ok(await requestCompletion(f), 201);
    assert.equal((await completionDecision(f, r, 'rejected', manager, {
      reason: ' '
    })).status, 400);
    assert.equal((await request(manager, completionPath(f) + '/' + new mongoose.Types.ObjectId() + '/decision', await completionBody(f, {
      decision: 'confirmed'
    }))).status, 404);
    assert.equal((await request(owner, '/completion-requests?ownerId=' + peer.employee._id)).status, 400);
    for (const Model of [completionRecords.CompletionRequest, completionRecords.CompletionDecision, completionRecords.CompletionEvent]) await assert.rejects(Model.deleteMany({}), /insert-only/);
  });
  await t.test('explicit migration preserves legacy completed state and immutable approvals without inventing confirmations', async () => {
    const empty = {
      completionRevision: undefined,
      currentCompletionRequestId: undefined,
      confirmedCompletionId: undefined,
      completedAt: undefined
    };
    const f = await ready(100, empty),
      historical = await ready(100, empty);
    await Goal.updateOne({
      _id: historical.g._id
    }, {
      status: 'completed'
    });
    const frozen = await Goal.findById(historical.g._id).lean(),
      before = await snapshot();
    const dry = await completionMigration.runMigration({
      organizationId: org._id
    });
    assert.equal(dry.initialized, 0);
    assert.deepEqual(await snapshot(), before);
    const applied = await completionMigration.runMigration({
      organizationId: org._id,
      apply: true
    });
    assert.equal(applied.initialized, 1);
    assert.deepEqual(await Goal.findById(historical.g._id).lean(), frozen);
    assert.equal(await completionRecords.CompletionRequest.countDocuments(), 0);
    assert.equal(await completionRecords.CompletionDecision.countDocuments(), 0);
    await complete(f);
  });
  await t.test('storage index absence fails closed and a lost post-commit receipt never repeats a request', async () => {
    const f = await ready(),
      idx = (await completionRecords.CompletionDecision.collection.listIndexes().toArray()).find(i => i.unique);
    await completionRecords.CompletionDecision.collection.dropIndex(idx.name);
    try {
      assert.equal((await requestCompletion(f)).status, 503);
    } finally {
      await completionRecords.CompletionDecision.collection.createIndex({
        requestId: 1
      }, {
        unique: true
      });
    }
    const original = mongoose.connection.transaction;
    const mock = t.mock.method(mongoose.connection, 'transaction', async function (...args) {
      const result = await original.apply(this, args);
      const error = Error('Lost completion receipt');
      error.hasErrorLabel = x => x === 'UnknownTransactionCommitResult';
      throw error;
    });
    const response = await requestCompletion(f);
    mock.mock.restore();
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'UNCERTAIN_WRITE');
    assert.equal(await completionRecords.CompletionRequest.countDocuments({
      goalId: f.g._id
    }), 1);
    assert.equal((await Goal.findById(f.g._id)).completionRevision, 1);
  });
  await t.test('stale root definition can be rejected using current revisions while preserving the submitted version', async () => {
    const f = await ready(),
      r = ok(await requestCompletion(f), 201);
    await Goal.updateOne({
      _id: f.g._id
    }, {
      $inc: {
        version: 1
      }
    });
    const confirmation = await completionDecision(f, r);
    assert.equal(confirmation.status, 409);
    assert.equal(confirmation.body.code, 'STALE_PROOF');
    ok(await completionDecision(f, r, 'rejected'));
    const d = await completionRecords.CompletionDecision.findOne({
      requestId: r.requestId
    }).lean();
    assert.equal(d.goalVersion, 1);
    assert.equal(d.currentVersion, 2);
    const row = ok(await request(manager, '/completion-requests')).requests.find(x => x.id === r.requestId);
    assert.equal(row.status, 'rejected');
    assert.equal(row.snapshot.version, 1);
    assert.equal(row.current.version, 2);
  });
  await t.test('complete authorized workspace limit returns an error without truncated Goal rows', async () => {
    const f = await goal(await plan()),
      template = await Goal.findById(f.g._id).lean();
    delete template._id;
    await Goal.collection.insertMany(Array.from({
      length: 2000
    }, () => ({
      ...template,
      _id: new mongoose.Types.ObjectId(),
      title: 'Workspace ' + ++serial
    })));
    const response = await request(owner, '/completion-requests');
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'SIZE_LIMIT');
    assert.equal(response.body.data, undefined);
  });
 await t.test('all four scopes complete recursively through independently confirmed organization, department, team and individual Goals',async()=>{
  const p=await plan(),root=await goal(p,'organization',null,0),dep=await goal(p,'department',root,0),unit=await goal(p,'team',dep,0);
  const leaf=await activate(await goal(p,'individual',unit));await measured(leaf,100);await complete(leaf);
  for(const [parent,child]of [[unit,leaf],[dep,unit],[root,dep]]){
   await configure(parent,children([child,10000]));await activate(parent);await complete(parent);
  }
  for(const f of [root,dep,unit,leaf]){
   const g=await Goal.findById(f.g._id).lean();assert.equal(g.status,'completed');assert.equal(g.verifiedProgress,100);assert.equal(g.completionRevision,2);
  }
  const rows=ok(await request(manager,'/completion-requests')).requests;
  assert.equal(rows.length,4);assert.equal(rows.every(r=>r.status==='confirmed'&&!r.stale),true);
 });

});
