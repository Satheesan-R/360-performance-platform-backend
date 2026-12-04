const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'plans-integration-secret';
const app = require('../src/app');
const Organization = require('../src/modules/organization/models/organization');
const Employee = require('../src/modules/auth/models/employee');
const User = require('../src/modules/auth/models/usermodel');
const Department = require('../src/modules/organization/models/department');
const Team = require('../src/modules/organization/models/team');
const GoalPlan = require('../src/modules/goals/models/goalplan');
const Goal = require('../src/modules/goals/models/goal');
const { planReadFilter } = require('../src/modules/goals/services/readaccess');

// Never use the application's database URI. Use a separate DB from overview tests.
const uri = process.env.GOALS_PLANS_TEST_URI;
test('Plan reads with actual JWT, HTTP and MongoDB', { skip: !uri && 'Set GOALS_PLANS_TEST_URI to an empty dedicated *_test database' }, async (t) => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  assert.notEqual(uri, process.env.GOALS_OVERVIEW_TEST_URI, 'Integration suites require separate databases');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000, autoIndex: false });
  let server;
  const created = new Map();
  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
      for (const [Model, ids] of [...created].reverse()) await Model.deleteMany({ _id: { $in: ids } });
    } finally { await mongoose.disconnect(); }
  });
  for (const collection of await mongoose.connection.db.listCollections().toArray()) {
    assert.equal(await mongoose.connection.db.collection(collection.name).countDocuments(), 0,
      'Refusing to add fixtures to a non-empty test database');
  }
  async function insert(Model, data) {
    let doc;
    if ([Goal, GoalPlan].includes(Model) && data.organizationId === null) {
      doc = { ...data, _id: new mongoose.Types.ObjectId() };
      await Model.collection.insertOne(doc);
    } else doc = await Model.create(data);
    if (!created.has(Model)) created.set(Model, []);
    created.get(Model).push(doc._id);
    return doc;
  }
  const org = await insert(Organization, { name: 'Plan reads test', code: 'PLANS' });
  const foreignId = new mongoose.Types.ObjectId();
  let sequence = 0;
  function token(user, extra = {}) {
    return jwt.sign({ id: String(user._id), role: 'admin', ...extra }, process.env.JWT_SECRET);
  }
  async function person(role = 'employee', organizationId = org._id, extra = {}) {
    const number = ++sequence;
    const employee = await insert(Employee, { organizationId, employeeNumber: `P-${number}`,
      firstName: `Owner${number}`, lastName: 'Test', workEmail: `plan${number}@example.test`, ...extra });
    const user = await insert(User, { employee: employee._id, email: employee.workEmail, role, status: 'active' });
    return { employee, user, token: token(user) };
  }
  const hr = await person('hr');
  const own = await person();
  const other = await person();
  const lead = await person('tech_lead');
  const manager = await person('department_manager');
  const roleOnly = await person('department_manager');
  const report = await person('employee', org._id, { managerId: lead.employee._id });
  const legacy = await person('employee', null, { managerId: lead.employee._id });
  const foreign = await person('employee', foreignId);
  const department = await insert(Department, { organizationId: org._id, name: 'Managed', code: 'PLANS-D', headEmployeeId: manager.employee._id });
  const team = await insert(Team, { organizationId: org._id, name: 'Led', code: 'PLANS-T', departmentId: department._id,
    teamLeadEmployeeId: lead.employee._id });
  const member = await person('employee', org._id, { teamId: team._id, departmentId: department._id });
  const foreignTeam = await insert(Team, { organizationId: foreignId, name: 'Foreign', code: 'FOREIGN', departmentId: new mongoose.Types.ObjectId() });
  const badMembership = await person('employee', org._id, { teamId: foreignTeam._id });
  async function plan(name, status, organizationId = org._id) {
    return insert(GoalPlan, { organizationId, name, status, description: name === 'Banking' ? 'Delivery special' : '',
      startDate: new Date('2027-01-01'), endDate: new Date('2027-06-30'), createdBy: hr.user._id });
  }
  const first = await plan('Banking', 'active');
  const second = await plan('Banking', 'active');
  const draft = await plan('Development', 'draft');
  const closed = await plan('Digital', 'closed');
  const archived = await plan('Old', 'archived');
  const literal = await plan('Literal .* [Q]', 'active');
  const foreignPlan = await plan('Foreign secret', 'active', foreignId);
  const nullPlan = await plan('Legacy secret', 'draft', null);
  async function goal(owner, extra = {}) {
    return insert(Goal, { organizationId: org._id, planId: first._id, title: `Goal ${++sequence}`,
      description: 'PRIVATE GOAL DESCRIPTION', level: 'individual', ownerEmployeeId: owner.employee._id,
      status: 'active', createdBy: hr.user._id, ...extra });
  }
  for (let i = 0; i < 8; i++) await goal(own, { status: ['draft', 'active', 'completed', 'cancelled'][i % 4] });
  await goal(other);
  await goal(report);
  await goal(member);
  await goal(hr, { level: 'organization' });
  await goal(member, { level: 'team', teamId: team._id });
  await goal(other, { planId: second._id });
  await goal(legacy);
  await goal(foreign);
  await goal(own, { organizationId: null });
  await goal(own, { organizationId: foreignId });
  await goal(own, { planId: foreignPlan._id });
  await goal(own, { planId: nullPlan._id });
  await goal(own, { planId: new mongoose.Types.ObjectId() });
  await goal(own, { ownerEmployeeId: new mongoose.Types.ObjectId() });
  // The write lock and Mongoose version are not business policy/version fields.
  await GoalPlan.collection.updateOne({ _id: first._id }, { $set: { __v: 8, writeVersion: 19 } });
  server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor = own, path = '/plans', method = 'GET') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/goals${path}`, {
      method, headers: actor ? { Authorization: `Bearer ${actor.token}` } : {},
    });
    return { response, body: await response.json() };
  }
  const expectedSummary = { total: 6, draft: 1, active: 3, closed: 1, archived: 1 };
  await t.test('authentication, database role/status and strict employee organization', async () => {
    for (const path of ['/plans', `/plans/${first._id}`]) {
      assert.equal((await request(null, path)).response.status, 401);
      assert.equal((await request({ token: 'invalid' }, path)).response.status, 401);
      for (const actor of [legacy, foreign]) assert.equal((await request(actor, path)).response.status, 403);
      assert.equal((await request({ token: token(own.user, { purpose: 'activation' }) }, path)).response.status, 401);
    }
    await User.updateOne({ _id: legacy.user._id }, { role: 'hr' });
    assert.equal((await request(legacy)).response.status, 403);
    await User.updateOne({ _id: own.user._id }, { status: 'disabled' });
    assert.equal((await request(own)).response.status, 401);
    await User.updateOne({ _id: own.user._id }, { status: 'active' });
    const unlinked = await insert(User, { email: 'unlinked-plans@example.test', status: 'active', role: 'admin' });
    assert.equal((await request({ token: token(unlinked) })).response.status, 403);
    assert.equal(planReadFilter(null), null);
    assert.equal(planReadFilter({ organizationId: org._id }), null);
  });
  await t.test('complete summary before filters, literal search, status and bounded pagination', async () => {
    const all = await request(own);
    assert.equal(all.response.status, 200);
    assert.equal(all.response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Object.keys(all.body).sort(), ['data', 'success']);
    assert.deepEqual(all.body.data.summary, expectedSummary);
    assert.deepEqual(all.body.data.pagination, { page: 1, limit: 6, total: 6 });
    assert.deepEqual(all.body.data.access, { createPlan: false });
    const byDescription = (await request(own, '/plans?search=SPECIAL&status=active&limit=1')).body.data;
    assert.equal(byDescription.plans.length, 1);
    assert.equal(byDescription.pagination.total, 2);
    assert.deepEqual(byDescription.summary, expectedSummary);
    assert.equal((await request(own, '/plans?search=bank')).body.data.pagination.total, 2);
    assert.equal((await request(own, '/plans?search=.*')).body.data.pagination.total, 1);
    assert.equal((await request(own, '/plans?search=%5BQ%5D')).body.data.plans[0].id, String(literal._id));
    for (const [status, count] of Object.entries(expectedSummary).filter(([key]) => key !== 'total')) {
      const data = (await request(own, `/plans?status=${status}`)).body.data;
      assert.equal(data.pagination.total, count);
      assert.ok(data.plans.every((p) => p.status === status));
      assert.deepEqual(data.summary, expectedSummary);
    }
    const noMatch = (await request(own, '/plans?search=absent')).body.data;
    assert.deepEqual(noMatch.plans, []);
    assert.equal(noMatch.pagination.total, 0);
    assert.deepEqual(noMatch.summary, expectedSummary);
    assert.equal((await request(own, '/plans?status=all&limit=100&page=100000')).body.data.plans.length, 0);
  });
  await t.test('deterministic title/ID order across pages and overlapping active Plans', async () => {
    const one = (await request(own, '/plans?limit=1')).body.data;
    const two = (await request(own, '/plans?limit=1&page=2')).body.data;
    const ordered = [first, second].map((p) => String(p._id)).sort();
    assert.deepEqual([one.plans[0].id, two.plans[0].id], ordered);
    assert.equal(one.pagination.total, 6);
    const active = (await request(own, '/plans?status=active')).body.data.plans;
    assert.equal(active.length, 3);
    assert.ok(active.every((p) => p.startDate === '2027-01-01' && p.endDate === '2027-06-30'));
    assert.deepEqual((await request(own)).body, (await request(own)).body);
  });
  await t.test('Objective counts use all authorized Goals and real relationships', async () => {
    for (const [actor, count] of [[own, 9], [other, 2], [roleOnly, 1], [lead, 4], [manager, 3], [member, 3], [badMembership, 1], [hr, 13]]) {
      const detail = (await request(actor, `/plans/${first._id}`)).body.data;
      assert.equal(detail.visibleObjectives, count, actor.employee.firstName);
      const list = (await request(actor, '/plans?search=Banking')).body.data;
      assert.equal(list.plans.find((p) => p.id === String(first._id)).visibleObjectives, count);
    }
    assert.equal((await request(own, `/plans/${second._id}`)).body.data.visibleObjectives, 0);
    assert.equal((await request(own, `/plans/${draft._id}`)).body.data.visibleObjectives, 0);
    // A valid Plan stays readable when the actor cannot read its Goals.
    assert.equal((await request(own, `/plans/${second._id}`)).response.status, 200);
  });
  await t.test('detail allowlist, unavailable policies, dates, canonical IDs and safe direct access', async () => {
    const { response, body } = await request(own, `/plans/${String(first._id).toUpperCase()}`);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(body.data).sort(), ['id', 'title', 'description', 'startDate', 'endDate', 'status',
      'visibleObjectives', 'canViewDetails', 'approvalRequired', 'graceDays', 'version'].sort());
    assert.equal(body.data.id, String(first._id));
    assert.equal(body.data.title, first.name);
    for (const key of ['approvalRequired', 'graceDays', 'version']) assert.equal(body.data[key], null);
    assert.equal(body.data.canViewDetails, true);
    const missing = await request(own, `/plans/${new mongoose.Types.ObjectId()}`);
    for (const id of [foreignPlan._id, nullPlan._id]) {
      const unavailable = await request(own, `/plans/${id}`);
      assert.equal(unavailable.response.status, 404);
      assert.deepEqual(unavailable.body, missing.body);
    }
    assert.equal((await request(own, '/plans/invalid')).response.status, 400);
    const injected = await request(own, `/plans?organizationId=${foreignId}&role=admin&employeeId=${hr.employee._id}`);
    assert.deepEqual(injected.body.data.summary, expectedSummary);
    assert.equal(injected.body.data.plans.find((p) => p.id === String(first._id)).visibleObjectives, 9);
    assert.equal(JSON.stringify(injected.body).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(injected.body).includes('Foreign secret'), false);
  });
  await t.test('malformed/repeated filter and pagination input uses safe 400 errors', async () => {
    for (const query of ['status=x', 'status=active&status=draft', 'search=x&search=y', 'search=' + 'a'.repeat(121),
      'page=0', 'page=100001', 'page=1.2', 'page=1e2', 'page=-1', 'page=1&page=2', 'limit=0', 'limit=101', 'limit=1&limit=2']) {
      const { response, body } = await request(own, `/plans?${query}`);
      assert.equal(response.status, 400, query);
      assert.equal(body.success, false);
      assert.equal('stack' in body, false);
    }
  });
  await t.test('overview remains compatible and Plan detail links now work', async () => {
    const overview = (await request(own, '/overview')).body.data;
    assert.equal(overview.plans.length, 6);
    assert.equal(overview.summary.visibleObjectives, 9);
    assert.equal(overview.summary.averageVerifiedProgress, null);
    assert.ok(overview.plans.every((p) => p.canViewDetails));
    assert.ok(overview.goals.every((g) => !g.canViewDetails));
    for (const p of overview.plans) {
      const detail = (await request(own, `/plans/${p.id}`)).body.data;
      for (const key of ['id', 'title', 'startDate', 'endDate', 'status']) assert.equal(detail[key], p[key]);
    }
  });
  await t.test('all reads preserve data; edit/lifecycle routes stay unavailable', async () => {
    const beforePlans = await GoalPlan.find().sort({ _id: 1 }).lean();
    const beforeGoals = await Goal.find().sort({ _id: 1 }).lean();
    await request(hr);
    await request(hr, `/plans/${first._id}`);
    // Stage 03 mounts creation, but an absent body must fail before any write.
    assert.equal((await request(hr, '/plans', 'POST')).response.status, 400);
    for (const [path, method] of [[`/plans/${first._id}`, 'PATCH'],
      [`/plans/${first._id}/activate`, 'POST'], [`/plans/${closed._id}/close`, 'POST'],
      [`/plans/${archived._id}/archive`, 'POST']]) assert.equal((await request(hr, path, method)).response.status, 404);
    assert.deepEqual(await GoalPlan.find().sort({ _id: 1 }).lean(), beforePlans);
    assert.deepEqual(await Goal.find().sort({ _id: 1 }).lean(), beforeGoals);
  });
  await t.test('department visibility uses the same population for Plan and Objective counts', async () => {
    const departmentGoal = await goal(member, { level: 'department', departmentId: department._id,
      title: 'Department draft', status: 'draft', creationMode: 'assign', createdByEmployeeId: hr.employee._id,
      approval: 'not_submitted', aggregationMode: 'own_key_results', reportedProgress: 0, verifiedProgress: null, version: 1 });
    try {
      for (const [actor, visible] of [[manager, true], [member, true], [own, false], [hr, true]]) {
        const objectives = (await request(actor, `/objectives?planId=${first._id}&limit=100`)).body.data;
        const detail = (await request(actor, `/plans/${first._id}`)).body.data;
        assert.equal(objectives.objectives.some((row) => row.id === String(departmentGoal._id)), visible);
        assert.equal(detail.visibleObjectives, objectives.pagination.total);
      }
    } finally { await Goal.deleteOne({ _id: departmentGoal._id }); }
  });
  await t.test('empty authorized Plan population returns zero summaries', async () => {
    await GoalPlan.deleteMany({ organizationId: org._id });
    const { response, body } = await request(own);
    assert.equal(response.status, 200);
    assert.deepEqual(body.data.plans, []);
    assert.deepEqual(body.data.summary, { total: 0, draft: 0, active: 0, closed: 0, archived: 0 });
    assert.equal(body.data.pagination.total, 0);
  });
});
