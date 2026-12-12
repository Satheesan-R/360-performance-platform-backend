'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage06-isolated-integration-secret';
const app = require('../src/app');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'), Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'), Team: require('../src/modules/organization/models/team'),
  GoalPlan: require('../src/modules/goals/models/goalplan'), Goal: require('../src/modules/goals/models/goal'),
  KeyResult: require('../src/modules/goals/models/keyresult'), GoalCheckIn: require('../src/modules/goals/models/goalcheckin'),
};
const { Organization, User, Employee, Department, Team, GoalPlan, Goal, KeyResult, GoalCheckIn } = models;
const { createKeyResultsRepository, createDetailLoader } = require('../src/modules/goals/services/key-results.repository');
const { createKeyResultsService } = require('../src/modules/goals/services/key-results.service');
const legacy = require('../src/modules/goals/services/goalservice');
const uri = process.env.GOALS_KEY_RESULTS_TEST_URI;
const definition = { title: 'Deliver APIs', type: 'increase', baseline: 0, target: 10, unit: 'APIs', evidenceRequired: false, expectedVersion: 1 };
test('Stage 06 actual HTTP/JWT/MongoDB persistence, history locks, transactions and concurrency', {
  skip: !uri && 'Set GOALS_KEY_RESULTS_TEST_URI to a separate empty replica-set *_test database',
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const name of ['GOALS_CREATE_OBJECTIVE_TEST_URI', 'GOALS_OBJECTIVES_TEST_URI', 'GOALS_PLANS_TEST_URI', 'GOALS_OVERVIEW_TEST_URI', 'GOALS_CREATE_PLAN_TEST_URI']) assert.notEqual(uri, process.env[name]);
  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  await require('./fixtures/history-test-context').install(t);
  const topology = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(topology.setName || topology.msg === 'isdbgrid', 'Real transaction support required');
  let server; const created = new Map();
  t.after(async () => {
    try {
      if (server) await new Promise(resolve => server.close(resolve));
      for (const [Model, ids] of [...created].reverse()) await Model.deleteMany({ _id: { $in: [...ids] } });
    } finally { await mongoose.disconnect(); }
  });
  for (const collection of await mongoose.connection.db.listCollections().toArray()) assert.equal(await mongoose.connection.db.collection(collection.name).countDocuments(), 0, 'Refusing non-empty database');
  for (const Model of Object.values(models)) { await Model.createCollection(); await Model.createIndexes(); }
  const remember = (Model, id) => { if (!created.has(Model)) created.set(Model, new Set()); created.get(Model).add(String(id)); };
  async function insert(Model, data) { const result = await Model.create(data); remember(Model, result._id); return result; }
  const org = await insert(Organization, { name: 'Stage06', code: 'S06' }); let serial = 0;
  async function person(role, extra = {}) {
    const n = ++serial;
    const employee = await insert(Employee, { organizationId: org._id, employeeNumber: 'S06-' + n, firstName: 'Person' + n, lastName: 'Test',
      workEmail: 's06-' + n + '@example.test', personalEmail: 'PRIVATE@example.test', phone: 'PRIVATE-PHONE', ...extra });
    const user = await insert(User, { email: employee.workEmail, employee: employee._id, role, status: 'active' });
    await Employee.updateOne({ _id: employee._id }, { user: user._id });
    return { employee, user, auth: { id: String(user._id) }, token: jwt.sign({ id: String(user._id), role: 'admin' }, process.env.JWT_SECRET) };
  }
  const hr = await person('hr'), manager = await person('department_manager'), lead = await person('tech_lead');
  const outsider = await person('employee'), foreign = await person('employee', { organizationId: new mongoose.Types.ObjectId() });
  const dep = await insert(Department, { organizationId: org._id, name: 'Engineering', code: 'S06-D', headEmployeeId: manager.employee._id });
  const team = await insert(Team, { organizationId: org._id, name: 'Backend', code: 'S06-T', departmentId: dep._id, teamLeadEmployeeId: lead.employee._id });
  await Employee.updateMany({ _id: { $in: [manager.employee._id, lead.employee._id] } }, { departmentId: dep._id });
  const owner = await person('employee', { departmentId: dep._id, teamId: team._id, managerId: lead.employee._id });
  const plan = await insert(GoalPlan, { organizationId: org._id, name: 'Delivery', startDate: '2027-01-01', endDate: '2027-06-30',
    status: 'active', createdBy: hr.user._id, version: 1 });
  async function goal(extra = {}) { return insert(Goal, { organizationId: org._id, planId: plan._id, title: 'Outcome ' + ++serial,
    description: 'Safe outcome', level: 'individual', ownerEmployeeId: owner.employee._id, standaloneReason: 'Independent outcome',
    status: 'draft', approval: 'not_submitted', aggregationMode: 'own_key_results', reportedProgress: 0, verifiedProgress: null,
    version: 1, creationMode: 'assign', createdByEmployeeId: hr.employee._id, createdBy: hr.user._id, ...extra }); }
  server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor, route, body, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals' + route, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await res.json();
    if (res.ok) for (const key of data.data?.keyResults || []) remember(KeyResult, key.id);
    return { status: res.status, body: data };
  }
  const path = g => '/objectives/' + g._id;
  const assertNoWrite = async (actor, g, body, status, suffix = '/key-results', method = 'POST') => {
    const before = await Goal.collection.findOne({ _id: g._id }), count = await KeyResult.countDocuments();
    const result = await request(actor, path(g) + suffix, body, method);
    assert.equal(result.status, status, JSON.stringify(result.body)); assert.equal(await KeyResult.countDocuments(), count);
    assert.deepEqual(await Goal.collection.findOne({ _id: g._id }), before); return result;
  };
  await t.test('authorized detail, safe owner projection, missing and foreign records, real JWT identity', async () => {
    const g = await goal();
    const result = await request(owner, path(g)); assert.equal(result.status, 200);
    const row = result.body.data; assert.equal(row.ownerId, String(owner.employee._id)); assert.equal(row.ownerName, owner.employee.firstName + ' Test');
    assert.equal(row.reportedProgress, 0); assert.equal(row.verifiedProgress, null); assert.equal(row.access.addKR, true);
    assert.equal(JSON.stringify(row).includes('PRIVATE'), false); assert.equal('organizationId' in row, false);
    assert.equal((await request(null, path(g))).status, 401);
    assert.equal((await request(outsider, path(g))).status, 404);
    assert.equal((await request(hr, '/objectives/' + new mongoose.Types.ObjectId())).status, 404);
    assert.equal((await request(hr, '/objectives/bad')).status, 404);
    const other = await goal({ organizationId: foreign.employee.organizationId }); assert.equal((await request(hr, path(other))).status, 404);
    assert.equal((await request(foreign, path(g))).status, 403);
  });
  await t.test('static creation options remain reachable before the parameter route', async () => {
    assert.equal((await request(hr, '/objectives/creation-options?mode=assign')).status, 200);
  });
  await t.test('all four scopes persist measurable definitions without achievements', async () => {
    for (const [level, employee, unit] of [['organization', hr.employee, { standaloneReason: undefined }],
      ['department', manager.employee, { departmentId: dep._id }], ['team', lead.employee, { teamId: team._id }], ['individual', owner.employee, {}]]) {
      const g = await goal({ level, ownerEmployeeId: employee._id, ...unit });
      const result = await request(hr, path(g) + '/key-results', definition); assert.equal(result.status, 201, JSON.stringify(result.body));
      const row = result.body.data; assert.equal(row.version, 2); assert.equal(row.approval, 'not_submitted');
      const key = row.keyResults[0]; assert.equal(key.reportedActual, null); assert.equal(key.verifiedActual, null);
      assert.equal(key.reportedProgress, 0); assert.equal(key.verifiedProgress, null); assert.equal(key.hasCheckIns, false);
      const stored = await KeyResult.findById(key.id).lean(); assert.equal(stored.startValue, 0); assert.equal(stored.targetValue, 10);
      assert.equal(stored.createdBy.toString(), hr.user._id.toString()); assert.equal(stored.evidenceRequired, false);
      assert.equal(await GoalCheckIn.countDocuments({ goalId: g._id }), 0);
    }
  });
  await t.test('increase, decrease, milestone and complete PATCH persist with exact version increments', async () => {
    const g = await goal();
    const added = await request(owner, path(g) + '/key-results', { ...definition, type: 'decrease', baseline: 20, target: 5, unit: 'defects' });
    assert.equal(added.status, 201); const key = added.body.data.keyResults[0];
    const edit = { ...definition, title: 'Complete launch', type: 'milestone', target: 1, unit: 'completion', evidenceRequired: true, expectedVersion: 2 };
    const changed = await request(owner, path(g) + '/key-results/' + key.id, edit, 'PATCH');
    assert.equal(changed.status, 200, JSON.stringify(changed.body)); assert.equal(changed.body.data.version, 3);
    assert.equal(changed.body.data.keyResults[0].target, 1); assert.equal(changed.body.data.keyResults[0].evidenceRequired, true);
    assert.equal(changed.body.data.keyResults[0].reportedActual, null);
    const list = await request(owner, '/objectives?approval=not_submitted&search=' + encodeURIComponent(g.title));
    assert.equal(list.body.data.objectives.find(row => row.id === String(g._id)).approval, 'not_submitted');
    assert.equal(list.body.data.objectives.find(row => row.id === String(g._id)).canViewDetails, true);
  });
  await t.test('invalid definitions, unauthorized writes and wrong KR cannot advance version', async () => {
    const g = await goal(), other = await goal();
    for (const patch of [{ baseline: '0' }, { target: 0 }, { target: 1e13 }, { evidenceRequired: 'false' }, { reportedActual: 9 },
      { ownerId: String(owner.employee._id) }, { expectedVersion: 0 }, { type: 'milestone', target: 1 }, { title: '' }]) await assertNoWrite(owner, g, { ...definition, ...patch }, 400);
    await assertNoWrite(outsider, g, definition, 404);
    await assertNoWrite(owner, g, definition, 404, '/key-results/' + new mongoose.Types.ObjectId(), 'PATCH');
    const added = await request(hr, path(other) + '/key-results', definition);
    await assertNoWrite(owner, g, definition, 404, '/key-results/' + added.body.data.keyResults[0].id, 'PATCH');
    await assertNoWrite(owner, g, { ...definition, expectedVersion: 2 }, 409);
  });
  await t.test('pending/approved, non-draft Goals and closed/archived Plans are locked; rejected revisions remain eligible', async () => {
    for (const extra of [{ approval: 'pending' }, { approval: 'approved' }, { status: 'active' }, { status: 'completed' }, { status: 'cancelled' }]) {
      const g = await goal(extra); assert.equal((await request(owner, path(g))).body.data.access.addKR, false); await assertNoWrite(owner, g, definition, 409);
    }
    for (const approval of ['changes_requested', 'rejected']) assert.equal((await request(owner, path(await goal({ approval })) + '/key-results', definition)).status, 201);
    const g = await goal();
    for (const status of ['closed', 'archived']) {
      await GoalPlan.updateOne({ _id: plan._id }, { status });
      try { await assertNoWrite(owner, g, definition, 409); } finally { await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }); }
    }
  });
  await t.test('any historical entry, including rejected/corrected raw entries and zero cached count, locks the entire Goal', async () => {
    for (const status of ['rejected', 'corrected']) {
      const g = await goal(), add = await request(hr, path(g) + '/key-results', definition), key = add.body.data.keyResults[0];
      const checkId = new mongoose.Types.ObjectId(); remember(GoalCheckIn, checkId);
      await GoalCheckIn.collection.insertOne({ _id: checkId, organizationId: org._id, planId: plan._id, goalId: g._id,
        keyResultId: new mongoose.Types.ObjectId(key.id), sequence: 1, previousValue: 0, value: 5, status, updatedBy: hr.user._id });
      const detail = await request(hr, path(g)); assert.equal(detail.body.data.keyResults[0].hasCheckIns, true);
      assert.equal(detail.body.data.access.addKR, false);
      await assertNoWrite(hr, g, { ...definition, expectedVersion: 2 }, 409);
      await assertNoWrite(hr, g, { ...definition, title: 'Rename after history', expectedVersion: 2 }, 409, '/key-results/' + key.id, 'PATCH');
    }
  });
  await t.test('legacy and unknown/corrupt history stay read-only without implicit migration', async () => {
    const old = await insert(Goal, { organizationId: org._id, planId: plan._id, title: 'Legacy', level: 'individual', ownerEmployeeId: owner.employee._id, createdBy: hr.user._id });
    const before = await Goal.collection.findOne({ _id: old._id });
    const detail = await request(hr, path(old)); assert.equal(detail.body.data.version, null); assert.equal(detail.body.data.approval, null); assert.equal(detail.body.data.access.addKR, false);
    assert.deepEqual(await Goal.collection.findOne({ _id: old._id }), before);
    const g = await goal(), add = await request(hr, path(g) + '/key-results', definition), key = add.body.data.keyResults[0];
    await KeyResult.collection.updateOne({ _id: new mongoose.Types.ObjectId(key.id) }, { $unset: { checkInCount: '' } });
    const unknown = await request(hr, path(g)); assert.equal(unknown.body.data.keyResults[0].hasCheckIns, null);
    await assertNoWrite(hr, g, { ...definition, expectedVersion: 2 }, 409);
    const h = await goal(); const orphan = await insert(GoalCheckIn, { organizationId: org._id, planId: plan._id, goalId: h._id,
      keyResultId: new mongoose.Types.ObjectId(), sequence: 1, previousValue: 0, value: 1, updatedBy: hr.user._id });
    assert.ok(orphan); await assertNoWrite(hr, h, definition, 409);
  });
  await t.test('inaccessible parent remains undisclosed', async () => {
    const parent = await goal({ ownerEmployeeId: outsider.employee._id, title: 'PRIVATE-PARENT' });
    const child = await goal({ parentGoalId: parent._id, standaloneReason: undefined });
    const result = await request(owner, path(child)); assert.equal(result.status, 200); assert.equal(result.body.data.parent, null);
    assert.equal(result.body.data.alignment, 'unavailable'); assert.equal(JSON.stringify(result.body).includes(String(parent._id)), false);
  });
  await t.test('concurrent same-version writes commit exactly once', async () => {
    const g = await goal();
    const results = await Promise.all([request(hr, path(g) + '/key-results', definition), request(hr, path(g) + '/key-results', { ...definition, title: 'Competing definition' })]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
    assert.equal((await Goal.findById(g._id)).version, 2); assert.equal(await KeyResult.countDocuments({ goalId: g._id }), 1);
  });
  const build = (load = createDetailLoader(models), entities = models) => createKeyResultsService({ repository: createKeyResultsRepository({ entities, loadAuthorizedDetail: load }) });
  async function raced(change, restore, code) {
    const g = await goal(), loader = createDetailLoader(models); let changed = false, reads = 0;
    const load = async (...args) => { const snapshot = await loader(...args); reads++; if (!changed && args[2]) { changed = true; await change(g); } return snapshot; };
    try {
      await assert.rejects(build(load).add(hr.auth, String(g._id), definition), { statusCode: code });
      assert.ok(reads >= 2); assert.equal((await Goal.findById(g._id)).version, 1); assert.equal(await KeyResult.countDocuments({ goalId: g._id }), 0);
    } finally { await restore(g); }
  }
  await t.test('actual transaction conflict rechecks Plan closure and account authority', async () => {
    await raced(() => legacy.updatePlan(hr.auth, String(plan._id), { status: 'closed' }), () => GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }), 409);
    await raced(() => User.updateOne({ _id: owner.user._id }, { status: 'disabled' }), () => User.updateOne({ _id: owner.user._id }, { status: 'active' }), 403);
    await raced(() => Employee.updateOne({ _id: owner.employee._id }, { teamId: new mongoose.Types.ObjectId() }),
      () => Employee.updateOne({ _id: owner.employee._id }, { teamId: team._id }), 403);
    await raced(g => Goal.updateOne({ _id: g._id }, { approval: 'pending' }), () => Promise.resolve(), 409);
  });
  await t.test('a simulated future first-check-in on an existing KR shares the Plan lock and prevents a stale edit', async () => {
    const g = await goal();
    const added = await request(hr, path(g) + '/key-results', definition), key = added.body.data.keyResults[0];
    const loader = createDetailLoader(models); let measured = false, reads = 0;
    const load = async (...args) => {
      const snapshot = await loader(...args); reads++;
      if (!measured && args[2]) {
        measured = true;
        await mongoose.connection.transaction(async session => {
          await GoalPlan.updateOne({ _id: plan._id }, { $inc: { writeVersion: 1 } }, { session });
          const checkId = new mongoose.Types.ObjectId(); remember(GoalCheckIn, checkId);
          // Test-only future writer; no production check-in route is introduced.
          await GoalCheckIn.create([{ _id: checkId, organizationId: org._id, planId: plan._id, goalId: g._id,
            keyResultId: key.id, sequence: 1, previousValue: 0, value: 1, updatedBy: hr.user._id }], { session });
          await KeyResult.updateOne({ _id: key.id }, { $set: { currentValue: 1, checkInCount: 1 } }, { session });
        });
      }
      return snapshot;
    };
    await assert.rejects(build(load).edit(hr.auth, String(g._id), key.id, { ...definition, target: 20, expectedVersion: 2 }), { statusCode: 409 });
    assert.ok(reads >= 2); assert.equal((await Goal.findById(g._id)).version, 2);
    const stored = await KeyResult.findById(key.id); assert.equal(stored.targetValue, 10); assert.equal(stored.currentValue, 1);
    assert.equal(stored.checkInCount, 1); assert.equal(await GoalCheckIn.countDocuments({ keyResultId: key.id }), 1);
  });
  await t.test('failed actual insert rolls back business version, KR and authorization guard revisions', async () => {
    const g = await goal(), before = new Map();
    for (const Model of Object.values(models)) before.set(Model, await Model.collection.find().sort({ _id: 1 }).toArray());
    const entities = { ...models, KeyResult: { find: KeyResult.find.bind(KeyResult), updateOne: KeyResult.updateOne.bind(KeyResult),
      create: async (...args) => { await KeyResult.create(...args); throw new Error('Forced persistence failure'); } } };
    await assert.rejects(build(createDetailLoader(models), entities).add(hr.auth, String(g._id), definition), /Forced persistence failure/);
    for (const [Model, rows] of before) assert.deepEqual(await Model.collection.find().sort({ _id: 1 }).toArray(), rows);
  });
  await t.test('Plan closure waits when the KR transaction holds the guard first', async () => {
    const g = await goal(); let closure, completed = false;
    const entities = { ...models, KeyResult: { find: KeyResult.find.bind(KeyResult), updateOne: KeyResult.updateOne.bind(KeyResult),
      create: async (...args) => {
        closure = legacy.updatePlan(hr.auth, String(plan._id), { status: 'closed' }).then(() => { completed = true; });
        await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(completed, false);
        return KeyResult.create(...args);
      } } };
    try {
      const result = await build(createDetailLoader(models), entities).add(hr.auth, String(g._id), definition);
      for (const key of result.keyResults) remember(KeyResult, key.id);
      await closure; assert.equal(result.version, 2); assert.equal((await GoalPlan.findById(plan._id)).status, 'closed');
    } finally { if (closure) await closure; await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }); }
  });
  await t.test('legacy entry points cannot bypass expectedVersion, history or restarted lifecycle locks', async () => {
    const g = await goal();
    await assert.rejects(legacy.createKeyResult(hr.auth, String(g._id), { title: 'Bypass', type: 'milestone' }), { statusCode: 400 });
    const result = await legacy.createKeyResult(hr.auth, String(g._id), definition); const key = result.keyResults[0]; remember(KeyResult, key.id);
    await assert.rejects(legacy.updateKeyResult(hr.auth, key.id, { title: 'Partial' }), { statusCode: 400 });
    const edited = await legacy.updateKeyResult(hr.auth, key.id, { ...definition, expectedVersion: 2 }); assert.equal(edited.version, 3);
    await assert.rejects(legacy.updateGoal(hr.auth, String(g._id), { status: 'active' }), { statusCode: 409 });
    assert.equal((await request(hr, path(g) + '/activate', {})).status, 400);
    assert.equal((await request(hr, path(g) + '/approve', {})).status, 404);
  });
});
