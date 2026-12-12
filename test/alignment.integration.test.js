'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const mongoose = require('mongoose'), jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage07-isolated-integration-secret';
const app = require('../src/app');
const { createAlignmentRepository, createTrustedAdapters } = require('../src/modules/goals/services/alignment.repository');
const { createAlignmentService } = require('../src/modules/goals/services/alignment.service');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'), Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'), Team: require('../src/modules/organization/models/team'),
  GoalPlan: require('../src/modules/goals/models/goalplan'), Goal: require('../src/modules/goals/models/goal'),
  KeyResult: require('../src/modules/goals/models/keyresult'), GoalCheckIn: require('../src/modules/goals/models/goalcheckin'),
};
const { Organization, User, Employee, Department, Team, GoalPlan, Goal } = models;
const uri = process.env.GOALS_ALIGNMENT_TEST_URI;
test('Stage 07 real HTTP/JWT/MongoDB authorized snapshots and recursive alignment', {
  skip: !uri && 'Set GOALS_ALIGNMENT_TEST_URI to a distinct empty replica-set *_test database',
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const name of ['GOALS_OVERVIEW_TEST_URI', 'GOALS_PLANS_TEST_URI', 'GOALS_CREATE_PLAN_TEST_URI',
    'GOALS_OBJECTIVES_TEST_URI', 'GOALS_CREATE_OBJECTIVE_TEST_URI', 'GOALS_KEY_RESULTS_TEST_URI']) {
    assert.notEqual(uri, process.env[name]);
  }
  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 5000, monitorCommands: true });
  const topology = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(topology.setName || topology.msg === 'isdbgrid', 'Actual snapshot support required');
  let server; const created = new Map();
  t.after(async () => {
    try {
      if (server) await new Promise(resolve => server.close(resolve));
      for (const [Model, ids] of [...created].reverse()) await Model.deleteMany({ _id: { $in: [...ids] } });
    } finally { await mongoose.disconnect(); }
  });
  for (const collection of await mongoose.connection.db.listCollections().toArray()) {
    assert.equal(await mongoose.connection.db.collection(collection.name).countDocuments(), 0, 'Refusing non-empty database');
  }
  for (const Model of Object.values(models)) { await Model.createCollection(); await Model.createIndexes(); }
  const remember = (Model, id) => { if (!created.has(Model)) created.set(Model, new Set()); created.get(Model).add(String(id)); };
  async function insert(Model, data) { const result = await Model.create(data); remember(Model, result._id); return result; }
  const org = await insert(Organization, { name: 'Stage07', code: 'S07' }); let serial = 0;
  async function person(role, extra = {}) {
    const n = ++serial;
    const employee = await insert(Employee, { organizationId: org._id, employeeNumber: 'S07-' + n, firstName: 'Person' + n,
      lastName: 'Safe', workEmail: 's07-' + n + '@example.test', personalEmail: 'PRIVATE@example.test', phone: 'PRIVATE-PHONE', ...extra });
    const user = await insert(User, { email: employee.workEmail, employee: employee._id, role, status: 'active' });
    await Employee.updateOne({ _id: employee._id }, { user: user._id });
    return { employee, user, auth: { id: String(user._id) }, token: jwt.sign({ id: String(user._id), role: 'admin' }, process.env.JWT_SECRET) };
  }
  const hr = await person('hr'), manager = await person('department_manager'), lead = await person('tech_lead');
  const outsider = await person('employee'), roleOnly = await person('department_manager');
  const foreign = await person('employee', { organizationId: new mongoose.Types.ObjectId() });
  const nullOrg = await person('hr', { organizationId: null });
  const dep = await insert(Department, { organizationId: org._id, name: 'Engineering', code: 'S07-D', headEmployeeId: manager.employee._id });
  const team = await insert(Team, { organizationId: org._id, name: 'Backend', code: 'S07-T', departmentId: dep._id, teamLeadEmployeeId: lead.employee._id });
  await Employee.updateMany({ _id: { $in: [manager.employee._id, lead.employee._id] } }, { departmentId: dep._id });
  const owner = await person('employee', { departmentId: dep._id, teamId: team._id, managerId: lead.employee._id });
  const plan = await insert(GoalPlan, { organizationId: org._id, name: 'B Delivery', startDate: '2027-01-01', endDate: '2027-06-30',
    status: 'active', createdBy: hr.user._id, version: 1 });
  async function goal(extra = {}) { return insert(Goal, { organizationId: org._id, planId: plan._id, title: 'Outcome ' + ++serial,
    level: 'individual', ownerEmployeeId: owner.employee._id, standaloneReason: 'PRIVATE-REASON', status: 'draft',
    approval: 'not_submitted', aggregationMode: 'own_key_results', reportedProgress: 0, verifiedProgress: null,
    version: 1, creationMode: 'assign', createdByEmployeeId: hr.employee._id, createdBy: hr.user._id, ...extra }); }
  const root = await goal({ level: 'organization', title: 'A Organization', ownerEmployeeId: hr.employee._id });
  const department = await goal({ level: 'department', title: 'B Department', departmentId: dep._id, ownerEmployeeId: manager.employee._id, parentGoalId: root._id });
  const teamGoal = await goal({ level: 'team', title: 'C Team', teamId: team._id, ownerEmployeeId: lead.employee._id, parentGoalId: department._id });
  const child = await goal({ title: 'D Individual', parentGoalId: teamGoal._id });
  const skipped = await goal({ title: 'E Skipped', parentGoalId: root._id });
  const standalone = await goal({ title: 'F Standalone' });
  const hidden = await goal({ title: 'PRIVATE-PARENT', ownerEmployeeId: outsider.employee._id, level: 'department' });
  const unavailable = await goal({ title: 'G Unavailable', parentGoalId: hidden._id });
  server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor = hr, query = '?planId=' + plan._id, method = 'GET') {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals/alignment' + query,
      { method, headers: actor ? { Authorization: 'Bearer ' + actor.token } : {} });
    const body = res.headers.get('content-type')?.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, body, cache: res.headers.get('cache-control') };
  }
  const row = (result, doc) => result.body.data.goals.find(item => item.id === String(doc._id));
  async function snapshot() {
    const result = {};
    for (const { name } of (await mongoose.connection.db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name))) {
      result[name] = await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray();
    }
    return result;
  }
  await t.test('complete four-level forest, actual direct parents, skipped levels and standalone roots', async () => {
    const result = await request(owner); assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(row(result, child).parentId, String(teamGoal._id)); assert.equal(row(result, skipped).parentId, String(root._id));
    assert.equal(row(result, standalone).alignment, 'standalone'); assert.equal(row(result, root).alignment, 'root');
    assert.equal(result.cache, 'private, no-store');
    assert.deepEqual(result.body.data.goals.slice(0, 5).map(item => item.id), [root, department, teamGoal, child, skipped].map(doc => String(doc._id)));
  });
  await t.test('hidden parent ID/title, reason and private Employee data never enter HTTP response', async () => {
    const result = await request(owner);
    assert.equal(row(result, unavailable).alignment, 'unavailable'); assert.equal(row(result, unavailable).parentId, null);
    const encoded = JSON.stringify(result.body);
    for (const secret of ['PRIVATE', String(hidden._id), String(org._id), 'organizationId', 'standaloneReason', 'ownerEmployeeId']) assert.equal(encoded.includes(secret), false, secret);
    assert.equal(row(result, child).ownerName, owner.employee.firstName + ' Safe');
  });

  await t.test('only one authorized Goal aggregation; no arbitrary parent queries or ancestor expansion', async () => {
    const commands = [], client = mongoose.connection.getClient();
    const listen = event => { if (event.command.aggregate === Goal.collection.name || event.command.find === Goal.collection.name) commands.push(event.command); };
    client.on('commandStarted', listen);
    try { assert.equal((await request(owner)).status, 200); } finally { client.off('commandStarted', listen); }
    assert.equal(commands.length, 1); const command = commands[0];
    assert.equal(command.aggregate, Goal.collection.name); assert.equal(command.readConcern, undefined);
    assert.equal(String(command.pipeline[0].$match.$and[0].planId), String(plan._id));
    assert.equal(String(command.pipeline[0].$match.$and[0].organizationId), String(org._id));
    assert.equal(JSON.stringify(command.pipeline).includes('$graphLookup'), false); assert.ok(command.lsid);
  });
  await t.test('forged JWT admin role cannot expand employee or role-only manager visibility', async () => {
    for (const actor of [outsider, roleOnly]) {
      const result = await request(actor); assert.equal(result.status, 200);
      assert.equal(row(result, child), undefined); assert.equal(row(result, teamGoal), undefined);
      assert.equal(row(result, department), undefined); assert.ok(row(result, root));
    }
    assert.ok(row(await request(lead), child)); assert.ok(row(await request(manager), child));
  });
  await t.test('missing/foreign/null-org owner associations excluded before mapping', async () => {
    const bad = [await goal({ ownerEmployeeId: foreign.employee._id }), await goal({ ownerEmployeeId: nullOrg.employee._id }),
      await goal({ ownerEmployeeId: new mongoose.Types.ObjectId() }), await goal({ organizationId: foreign.employee.organizationId })];
    const result = await request(hr); assert.equal(result.status, 200);
    for (const doc of bad) assert.equal(row(result, doc), undefined);
  });
  await t.test('real authentication, strict identity mapping and inactive organization fail closed', async () => {
    assert.equal((await request(null)).status, 401);
    assert.equal((await request(foreign)).status, 403); assert.equal((await request(nullOrg)).status, 403);
    const unlinked = await insert(User, { email: 'unlinked-s07@example.test', status: 'active', role: 'admin' });
    const tokenFor = user => ({ token: jwt.sign({ id: String(user._id), role: 'admin' }, process.env.JWT_SECRET) });
    assert.equal((await request(tokenFor(unlinked))).status, 403);
    const purpose = { token: jwt.sign({ id: String(hr.user._id), purpose: 'activation' }, process.env.JWT_SECRET) };
    assert.equal((await request(purpose)).status, 401);
    await User.updateOne({ _id: owner.user._id }, { status: 'disabled' });
    try { assert.equal((await request(owner)).status, 401); } finally { await User.updateOne({ _id: owner.user._id }, { status: 'active' }); }
    await Employee.updateOne({ _id: owner.employee._id }, { user: new mongoose.Types.ObjectId() });
    try { assert.equal((await request(owner)).status, 403); } finally { await Employee.updateOne({ _id: owner.employee._id }, { user: owner.user._id }); }
    await Organization.updateOne({ _id: org._id }, { status: 'inactive' });
    try { assert.equal((await request(hr)).status, 403); } finally { await Organization.updateOne({ _id: org._id }, { status: 'active' }); }
  });
  await t.test('missing and foreign Plan responses are identical; only optional scalar ObjectId accepted', async () => {
    const foreignPlan = await insert(GoalPlan, { organizationId: foreign.employee.organizationId, name: 'PRIVATE-PLAN', startDate: '2027-01-01',
      endDate: '2027-06-30', createdBy: hr.user._id });
    const missing = await request(hr, '?planId=' + new mongoose.Types.ObjectId());
    const denied = await request(hr, '?planId=' + foreignPlan._id);
    assert.equal(missing.status, 404); assert.deepEqual(missing.body, denied.body); assert.equal(denied.status, 404);
    for (const query of ['?planId=bad', '?planId=', '?ownerId=' + owner.employee._id,
      '?planId=' + plan._id + '&planId=' + plan._id, '?planId[$ne]=null']) {
      const result = await request(hr, query); assert.equal(result.status, 400, query); assert.equal(result.body.code, 'INVALID_QUERY');
    }
    for (const method of ['POST', 'PATCH', 'DELETE']) assert.equal((await request(hr, '', method)).status, 404);
  });
  await t.test('default Plan uses stable name/ID order, authorized empty Plans remain selectable', async () => {
    const first = await insert(GoalPlan, { organizationId: org._id, name: 'A Empty', startDate: '2027-01-01', endDate: '2027-06-30', createdBy: hr.user._id });
    const result = await request(hr, ''); assert.equal(result.status, 200); assert.equal(result.body.data.planId, String(first._id));
    assert.deepEqual(result.body.data.goals, []); assert.ok(result.body.data.plans.some(item => item.id === String(plan._id)));
  });
  await t.test('actual no-authorized-Plan database scope returns an empty dataset', async () => {
    const plans = await GoalPlan.find({ organizationId: org._id }).select('_id').lean();
    await GoalPlan.collection.updateMany({ _id: { $in: plans.map(item => item._id) } }, { $set: { organizationId: foreign.employee.organizationId } });
    try {
      const result = await request(hr, ''); assert.equal(result.status, 200);
      assert.deepEqual(result.body.data, { planId: null, plans: [], goals: [] });
    } finally { await GoalPlan.collection.updateMany({ _id: { $in: plans.map(item => item._id) } }, { $set: { organizationId: org._id } }); }
  });
  await t.test('historical links survive closed/archived Plan, completed/cancelled Goals and changed memberships', async () => {
    await Goal.updateOne({ _id: root._id }, { status: 'cancelled' });
    await Goal.updateOne({ _id: child._id }, { status: 'completed' });
    await Employee.updateOne({ _id: lead.employee._id }, { departmentId: null, teamId: null });
    try {
      for (const status of ['closed', 'archived']) {
        await GoalPlan.updateOne({ _id: plan._id }, { status });
        const result = await request(hr); assert.equal(result.status, 200);
        assert.equal(row(result, child).parentId, String(teamGoal._id)); assert.equal(row(result, department).parentId, String(root._id));
        assert.equal(row(result, teamGoal).parentId, String(department._id));
      }
    } finally {
      await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' });
      await Goal.updateOne({ _id: root._id }, { status: 'draft' }); await Goal.updateOne({ _id: child._id }, { status: 'draft' });
      await Employee.updateOne({ _id: lead.employee._id }, { departmentId: dep._id });
    }
  });

  await t.test('visible invalid links detach, missing parents redact, no repair is persisted', async () => {
    const sameA = await goal({ level: 'team', teamId: team._id }), sameB = await goal({ level: 'team', teamId: team._id, parentGoalId: sameA._id });
    await Goal.collection.updateOne({ _id: sameA._id }, { $set: { parentGoalId: sameB._id } });
    const self = await goal(); await Goal.collection.updateOne({ _id: self._id }, { $set: { parentGoalId: self._id } });
    const badRoot = await goal({ level: 'organization', parentGoalId: child._id });
    const noReason = await goal({ standaloneReason: ' ' });
    const missingParentId = new mongoose.Types.ObjectId(), missing = await goal({ parentGoalId: missingParentId });
    const before = await snapshot(), result = await request(hr);
    assert.equal(result.status, 200); for (const doc of [sameA, sameB, self, badRoot, noReason]) {
      assert.equal(row(result, doc).alignment, 'invalid'); assert.equal(row(result, doc).parentId, null);
    }
    assert.equal(row(result, missing).alignment, 'unavailable'); assert.equal(JSON.stringify(result.body).includes(String(missingParentId)), false);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('malformed stored ObjectId relationship rejects the complete response without exposing raw values', async () => {
    const malformed = await goal();
    await Goal.collection.updateOne({ _id: malformed._id }, { $set: { parentGoalId: 'PRIVATE-MALFORMED-ID' } });
    try {
      const before = await snapshot(), result = await request(hr);
      assert.equal(result.status, 500); assert.equal(result.body.code, 'INVALID_HIERARCHY');
      assert.equal('data' in result.body, false); assert.equal(JSON.stringify(result.body).includes('PRIVATE'), false);
      assert.deepEqual(await snapshot(), before);
    } finally { await Goal.collection.updateOne({ _id: malformed._id }, { $set: { parentGoalId: null } }); }
  });
  await t.test('explicit progress zero, unsupported verification, legacy progress and positive-version approval', async () => {
    const current = await goal({ version: 2, reportedProgress: 35, verifiedProgress: 99 });
    const legacy = await insert(Goal, { organizationId: org._id, planId: plan._id, title: 'Legacy', level: 'organization',
      ownerEmployeeId: hr.employee._id, createdBy: hr.user._id });
    await Goal.collection.updateOne({ _id: legacy._id }, { $set: { progress: 88, verifiedProgress: 77, approval: 'approved' } });
    const result = await request(hr);
    assert.equal(row(result, current).approval, 'not_submitted'); assert.equal(row(result, current).reportedProgress, 35);
    assert.equal(row(result, current).verifiedProgress, null); assert.equal(row(result, standalone).reportedProgress, 0);
    assert.equal(row(result, legacy).approval, null); assert.equal(row(result, legacy).reportedProgress, null); assert.equal(row(result, legacy).verifiedProgress, null);
  });
  await t.test('real read-only snapshot remains internally consistent across concurrent account/Plan/Goal changes', async () => {
    const adapters = createTrustedAdapters(), original = adapters.loadAuthorizedPlans;
    adapters.loadAuthorizedPlans = async (...args) => {
      const context = await original(...args);
      // These test-only writes use a different connection session after the read snapshot exists.
      await User.updateOne({ _id: hr.user._id }, { status: 'disabled' });
      await GoalPlan.updateOne({ _id: plan._id }, { name: 'Concurrent Plan' });
      await Goal.updateOne({ _id: root._id }, { title: 'Concurrent Goal' });
      return context;
    };
    try {
      const data = await createAlignmentService(createAlignmentRepository(adapters)).get(hr.auth, { planId: String(plan._id) });
      assert.equal(data.goals.find(item => item.id === String(root._id)).title, 'A Organization');
      assert.equal(data.goals.find(item => item.id === String(root._id)).planTitle, 'B Delivery');
      assert.equal((await Goal.findById(root._id)).title, 'Concurrent Goal');
      assert.equal((await request(hr)).status, 401);
    } finally {
      await User.updateOne({ _id: hr.user._id }, { status: 'active' });
      await GoalPlan.updateOne({ _id: plan._id }, { name: 'B Delivery' });
      await Goal.updateOne({ _id: root._id }, { title: 'A Organization' });
    }
  });
  await t.test('HTTP reads and all denials leave every database document, version and lock counter unchanged', async () => {
    const before = await snapshot();
    for (const actor of [hr, owner, manager, lead, outsider, roleOnly, foreign, nullOrg, null]) await request(actor);
    await request(hr, '?planId=bad'); await request(hr, '?planId=' + new mongoose.Types.ObjectId());
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('actual database cap is applied after authorization: 2000 accepted, 2001 rejected', async () => {
    const bulkPlan = await insert(GoalPlan, { organizationId: org._id, name: 'Z Bulk', startDate: '2027-01-01', endDate: '2027-06-30',
      createdBy: hr.user._id, status: 'closed' });
    const docs = Array.from({ length: 2000 }, (_, index) => ({
      _id: new mongoose.Types.ObjectId(), organizationId: org._id, planId: bulkPlan._id,
      title: 'Bulk ' + String(index).padStart(4, '0'), level: 'organization', status: 'completed',
      ownerEmployeeId: hr.employee._id, createdBy: hr.user._id,
    }));
    for (const doc of docs) remember(Goal, doc._id);
    await Goal.collection.insertMany(docs);
    const hiddenOwnerGoal = await goal({ planId: bulkPlan._id, ownerEmployeeId: foreign.employee._id });
    const url = '?planId=' + bulkPlan._id, exact = await request(hr, url);
    assert.equal(exact.status, 200, JSON.stringify(exact.body).slice(0, 300)); assert.equal(exact.body.data.goals.length, 2000);
    assert.equal(row(exact, hiddenOwnerGoal), undefined);
    await goal({ planId: bulkPlan._id, level: 'organization', ownerEmployeeId: hr.employee._id });
    const overflow = await request(hr, url);
    assert.equal(overflow.status, 409); assert.equal(overflow.body.code, 'HIERARCHY_LIMIT'); assert.equal('data' in overflow.body, false);
  });
});
