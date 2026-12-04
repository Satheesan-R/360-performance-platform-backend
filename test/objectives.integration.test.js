const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'objectives-integration-secret';
const app = require('../src/app');
const Organization = require('../src/modules/organization/models/organization');
const Employee = require('../src/modules/auth/models/employee');
const User = require('../src/modules/auth/models/usermodel');
const Department = require('../src/modules/organization/models/department');
const Team = require('../src/modules/organization/models/team');
const GoalPlan = require('../src/modules/goals/models/goalplan');
const Goal = require('../src/modules/goals/models/goal');
const KeyResult = require('../src/modules/goals/models/keyresult');

const uri = process.env.GOALS_OBJECTIVES_TEST_URI;
test('Objective listing with actual JWT, HTTP and MongoDB', {
  skip: !uri && 'Set GOALS_OBJECTIVES_TEST_URI to an empty dedicated *_test database',
}, async (t) => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const other of [process.env.GOALS_PLANS_TEST_URI, process.env.GOALS_OVERVIEW_TEST_URI, process.env.GOALS_CREATE_PLAN_TEST_URI]) {
    assert.notEqual(uri, other, 'Integration suites require separate databases');
  }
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
  const org = await insert(Organization, { name: 'Objectives test', code: 'OBJECTIVES' });
  const foreignId = new mongoose.Types.ObjectId();
  let sequence = 0;
  const token = (user, extra = {}) => jwt.sign({ id: String(user._id), role: 'admin', ...extra }, process.env.JWT_SECRET);
  async function person(role = 'employee', organizationId = org._id, extra = {}) {
    const number = ++sequence;
    const employee = await insert(Employee, { organizationId, employeeNumber: `O-${number}`,
      firstName: `Owner${number}`, lastName: 'Test', workEmail: `obj${number}@example.test`,
      personalEmail: `private${number}@example.test`, ...extra });
    const user = await insert(User, { employee: employee._id, email: employee.workEmail, role, status: 'active' });
    return { employee, user, token: token(user) };
  }
  const hr = await person('hr');
  const own = await person('employee', org._id, { firstName: 'Kavitha', lastName: 'Owner' });
  const unrelated = await person('employee', org._id, { firstName: 'Secret', lastName: 'Owner' });
  const lead = await person('tech_lead');
  const manager = await person('department_manager');
  const roleOnly = await person('department_manager');
  const report = await person('employee', org._id, { managerId: lead.employee._id });
  const legacy = await person('employee', null, { managerId: lead.employee._id });
  const foreign = await person('employee', foreignId);
  const department = await insert(Department, { organizationId: org._id, name: 'Managed', code: 'OBJ-D', headEmployeeId: manager.employee._id });
  const team = await insert(Team, { organizationId: org._id, name: 'Led', code: 'OBJ-T', departmentId: department._id,
    teamLeadEmployeeId: lead.employee._id });
  const member = await person('employee', org._id, { departmentId: department._id, teamId: team._id });
  const foreignTeam = await insert(Team, { organizationId: foreignId, name: 'Foreign team', code: 'FOREIGN', departmentId: new mongoose.Types.ObjectId() });
  const badMembership = await person('employee', org._id, { teamId: foreignTeam._id });
  async function plan(name, organizationId = org._id) {
    return insert(GoalPlan, { organizationId, name, description: 'PLAN PRIVATE DESCRIPTION',
      startDate: new Date('2027-01-01'), endDate: new Date('2027-06-30'), status: 'active', createdBy: hr.user._id });
  }
  const first = await plan('Banking');
  const second = await plan('Overlapping');
  const emptyPlan = await plan('Empty');
  const foreignPlan = await plan('Foreign secret', foreignId);
  const nullPlan = await plan('Legacy secret', null);
  async function goal(owner, extra = {}) {
    return insert(Goal, { organizationId: org._id, planId: first._id, title: `Objective ${++sequence}`,
      description: 'Authorized objective description', level: 'individual', ownerEmployeeId: owner.employee._id,
      status: 'active', createdBy: hr.user._id, ...extra });
  }
  const ownGoals = [];
  for (let i = 0; i < 8; i++) ownGoals.push(await goal(own, {
    title: i < 2 ? 'Build API' : `Delivery ${i}`, status: ['active', 'draft', 'completed', 'cancelled'][i % 4],
  }));
  await goal(unrelated, { description: 'HIDDEN OBJECTIVE DESCRIPTION' });
  await goal(report);
  await goal(member);
  await goal(hr, { level: 'organization', title: 'Organization goal' });
  await goal(member, { level: 'team', teamId: team._id, title: 'Team goal' });
  await goal(own, { planId: second._id, title: 'Overlap' });
  const literal = await goal(own, { title: 'Literal .* [Q]' });
  const invalidMetric = await goal(own, { title: 'Unavailable metric' });
  const zeroMetric = await goal(own, { title: 'Zero KR' });
  const imitation = await goal(own, { title: 'Verified imitation' });
  await Goal.collection.updateOne({ _id: imitation._id }, { $set: { progress: 99, verifiedProgress: 99, approval: 'approved' } });
  const excluded = [];
  for (const [owner, extra] of [[legacy, {}], [foreign, {}], [own, { organizationId: null }],
    [own, { organizationId: foreignId }], [own, { planId: foreignPlan._id }], [own, { planId: nullPlan._id }],
    [own, { planId: new mongoose.Types.ObjectId() }], [own, { ownerEmployeeId: new mongoose.Types.ObjectId() }]]) {
    excluded.push(await goal(owner, { ...extra, description: 'EXCLUDED DESCRIPTION' }));
  }
  async function metric(goal, extra = {}) {
    return insert(KeyResult, { organizationId: org._id, planId: goal.planId, goalId: goal._id,
      title: 'Metric', type: 'increase', startValue: 0, targetValue: 100, currentValue: 50,
      createdBy: hr.user._id, ...extra });
  }
  await metric(ownGoals[0]);
  await metric(ownGoals[0], { organizationId: foreignId, currentValue: 100 });
  await metric(ownGoals[0], { planId: second._id, currentValue: 100 });
  await metric(zeroMetric, { type: 'milestone', startValue: 0, targetValue: 1, currentValue: 0 });
  await metric(invalidMetric, { startValue: 0, targetValue: 0, currentValue: 0 });
  server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor = own, query = '', path = '/objectives', method = 'GET') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/goals${path}${query}`, {
      method, headers: actor ? { Authorization: `Bearer ${actor.token}` } : {},
    });
    return { response, body: await response.json() };
  }
  const summary = { total: 14, active: 8, draft: 2, completed: 2, cancelled: 2 };
  await t.test('JWT authentication, database status and trusted User-to-Employee resolution', async () => {
    assert.equal((await request(null)).response.status, 401);
    assert.equal((await request({ token: 'invalid' })).response.status, 401);
    assert.equal((await request({ token: token(own.user, { purpose: 'activation' }) })).response.status, 401);
    for (const actor of [legacy, foreign]) assert.equal((await request(actor)).response.status, 403);
    await User.updateOne({ _id: legacy.user._id }, { role: 'hr' });
    assert.equal((await request(legacy)).response.status, 403);
    await User.updateOne({ _id: own.user._id }, { status: 'disabled' });
    assert.equal((await request(own)).response.status, 401);
    await User.updateOne({ _id: own.user._id }, { status: 'active' });
    const unlinked = await insert(User, { email: 'unlinked-objectives@example.test', status: 'active', role: 'admin' });
    assert.equal((await request({ token: token(unlinked) })).response.status, 403);
  });
  await t.test('complete summaries, filtered totals, default pagination and stable ordering', async () => {
    const result = await request(own);
    assert.equal(result.response.status, 200);
    assert.equal(result.response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(result.body.data.summary, summary);
    assert.deepEqual(result.body.data.pagination, { page: 1, limit: 5, total: 14 });
    assert.equal(result.body.data.objectives.length, 5);
    const page1 = (await request(own, '?limit=1')).body.data;
    const page2 = (await request(own, '?limit=1&page=2')).body.data;
    assert.deepEqual([page1.objectives[0].id, page2.objectives[0].id], ownGoals.slice(0, 2).map((g) => String(g._id)).sort());
    const beyond = (await request(own, '?page=100000&limit=100')).body.data;
    assert.deepEqual(beyond.objectives, []);
    assert.equal(beyond.pagination.total, 14);
    assert.deepEqual(beyond.summary, summary);
    assert.deepEqual((await request(own)).body, (await request(own)).body);
  });
  await t.test('manager/team visibility and organization/owner/Plan isolation apply before all counts', async () => {
    for (const [actor, count] of [[own, 14], [unrelated, 2], [lead, 4], [manager, 3], [member, 3], [roleOnly, 1], [badMembership, 1], [hr, 18]]) {
      const { response, body } = await request(actor, '?limit=100');
      assert.equal(response.status, 200);
      assert.equal(body.data.summary.total, count, actor.employee.firstName);
      assert.equal(body.data.pagination.total, count);
      assert.equal(body.data.objectives.length, count);
      assert.ok(body.data.objectives.every((row) => !excluded.some((goal) => String(goal._id) === row.id)));
      assert.deepEqual(body.data.access, { createGoal: [lead, manager, hr].includes(actor), proposeGoal: true });
    }
    const hidden = await request(own, '?search=Secret');
    assert.equal(hidden.body.data.pagination.total, 0);
    assert.equal(JSON.stringify(hidden.body).includes('HIDDEN'), false);
  });
  await t.test('literal title and authorized owner-name searches combine with all filters', async () => {
    const data = (await request(own, `?search=kAvItHa&planId=${String(first._id).toUpperCase()}&scope=individual&status=active&approval=unavailable&limit=100`)).body.data;
    assert.equal(data.pagination.total, 6);
    assert.deepEqual(data.summary, summary);
    assert.equal(data.objectives.length, 6);
    assert.ok(data.objectives.every((g) => g.ownerName === 'Kavitha Owner' && g.planId === String(first._id)));
    assert.equal((await request(own, '?search=build')).body.data.pagination.total, 2);
    assert.equal((await request(own, '?search=.*')).body.data.objectives[0].id, String(literal._id));
    assert.equal((await request(own, '?search=%5BQ%5D')).body.data.pagination.total, 1);
    assert.equal((await request(own, '?search=Authorized%20objective%20description')).body.data.pagination.total, 0);
    for (const status of ['active', 'draft', 'completed', 'cancelled']) {
      const filtered = (await request(own, `?status=${status}`)).body.data;
      assert.equal(filtered.pagination.total, summary[status]);
      assert.deepEqual(filtered.summary, summary);
    }
    for (const [scope, total] of [['organization', 1], ['team', 0], ['individual', 13], ['department', 0]]) {
      const filtered = (await request(own, `?scope=${scope}`)).body.data;
      assert.equal(filtered.pagination.total, total);
      assert.deepEqual(filtered.summary, summary);
    }
    assert.equal(Goal.schema.path('level').enumValues.includes('department'), true, 'Unified Stage 05 schema');
  });
  await t.test('inaccessible, missing, null-org and empty Plan filters return the same empty page', async () => {
    const options = (await request(own)).body.data.plans;
    assert.deepEqual(options.map((p) => p.id).sort(), [first, second, emptyPlan].map((p) => String(p._id)).sort());
    assert.ok(options.every((p) => Object.keys(p).sort().join(',') === 'id,title'));
    let expected;
    for (const planId of [foreignPlan._id, nullPlan._id, new mongoose.Types.ObjectId(), emptyPlan._id]) {
      const { response, body } = await request(own, `?planId=${planId}`);
      assert.equal(response.status, 200);
      assert.deepEqual(body.data.objectives, []);
      assert.equal(body.data.pagination.total, 0);
      assert.deepEqual(body.data.summary, summary);
      if (expected) assert.deepEqual(body, expected);
      expected = body;
    }
    assert.equal((await request(own, `?planId=${second._id}`)).body.data.pagination.total, 1);
  });
  await t.test('safe DTO, confirmed reported progress, null versus zero and unsupported approval', async () => {
    const data = (await request(own, '?limit=100')).body.data;
    const goal = data.objectives.find((row) => row.id === String(ownGoals[0]._id));
    assert.deepEqual(Object.keys(goal).sort(), ['id', 'title', 'description', 'planId', 'planTitle', 'scope', 'ownerName',
      'status', 'approval', 'reportedProgress', 'verifiedProgress', 'canViewDetails'].sort());
    assert.equal(goal.reportedProgress, 50);
    assert.equal(goal.description, 'Authorized objective description');
    assert.equal(goal.planTitle, 'Banking');
    assert.equal(data.objectives.find((row) => row.id === String(zeroMetric._id)).reportedProgress, 0);
    assert.equal(data.objectives.find((row) => row.id === String(invalidMetric._id)).reportedProgress, null);
    assert.equal(data.objectives.find((row) => row.id === String(imitation._id)).reportedProgress, 0);
    assert.ok(data.objectives.every((g) => g.approval === null && g.verifiedProgress === null && !g.canViewDetails));
    for (const approval of ['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected']) {
      const filtered = (await request(own, `?approval=${approval}`)).body.data;
      assert.deepEqual(filtered.objectives, []);
      assert.equal(filtered.pagination.total, 0);
      assert.deepEqual(filtered.summary, summary);
    }
    assert.equal((await request(own, '?approval=unavailable')).body.data.pagination.total, 14);
    for (const secret of ['private', 'workEmail', 'ownerEmployeeId', 'organizationId', 'createdBy', 'PLAN PRIVATE', 'EXCLUDED']) {
      assert.equal(JSON.stringify(data).includes(secret), false, secret);
    }
  });
  await t.test('malformed, unknown, repeated and object-shaped query filters return safe 400', async () => {
    for (const query of ['planId=bad', 'scope=unknown', 'status=closed', 'approval=verified', 'limit=0', 'limit=101',
      'page=0', 'page=100001', 'page=1.5', 'page=1e2', 'search=' + 'x'.repeat(121), 'search=x&search=y',
      'scope=team&scope=individual', 'limit=1&limit=2', 'status%5B%24ne%5D=draft',
      'planId%5B%24ne%5D=x', 'search%5Bx%5D=x', 'organizationId=x', 'employeeId=x', 'role=admin']) {
      const { response, body } = await request(own, `?${query}`);
      assert.equal(response.status, 400, query);
      assert.equal(body.success, false);
      assert.equal('stack' in body, false);
    }
  });
  await t.test('Stage 01/02 counts agree, Stage 03 creation remains authorized, and reads do not mutate', async () => {
    const before = new Map();
    for (const Model of [Organization, Employee, User, Department, Team, GoalPlan, Goal, KeyResult]) {
      before.set(Model, await Model.collection.find().sort({ _id: 1 }).toArray());
    }
    const listed = (await request(own, '?planId=all&limit=100')).body.data;
    const overview = (await request(own, '', '/overview')).body.data;
    assert.equal(overview.summary.visibleObjectives, listed.summary.total);
    assert.equal(overview.access.createGoal, listed.access.createGoal);
    assert.equal(overview.access.proposeGoal, listed.access.proposeGoal);
    for (const plan of listed.plans) {
      const detail = (await request(own, '', `/plans/${plan.id}`)).body.data;
      assert.equal(detail.visibleObjectives, listed.objectives.filter((row) => row.planId === plan.id).length);
    }
    assert.equal((await request(hr, '', '/plans')).body.data.access.createPlan, true);
    assert.equal((await request(own, '', '/plans')).body.data.access.createPlan, false);
    assert.equal((await request(hr, '', '/objectives', 'POST')).response.status, 400, 'Missing creation body cannot write');
    for (const [path, method] of [['/objectives', 'PATCH'], [`/objectives/${ownGoals[0]._id}`, 'GET'],
      [`/objectives/${ownGoals[0]._id}/approve`, 'POST']]) assert.equal((await request(hr, '', path, method)).response.status, 404);
    for (const [Model, docs] of before) assert.deepEqual(await Model.collection.find().sort({ _id: 1 }).toArray(), docs);
  });
  await t.test('empty authorized Goal population retains independent Plan options and zero counts', async () => {
    await Goal.deleteMany({ _id: { $in: created.get(Goal) } });
    const data = (await request(own)).body.data;
    assert.deepEqual(data.objectives, []);
    assert.equal(data.plans.length, 3);
    assert.deepEqual(data.summary, { total: 0, active: 0, draft: 0, completed: 0, cancelled: 0 });
    assert.equal(data.pagination.total, 0);
  });
});
