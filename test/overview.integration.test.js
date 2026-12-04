const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'overview-integration-secret';
const app = require('../src/app');
const Organization = require('../src/modules/organization/models/organization');
const Employee = require('../src/modules/auth/models/employee');
const User = require('../src/modules/auth/models/usermodel');
const Team = require('../src/modules/organization/models/team');
const Department = require('../src/modules/organization/models/department');
const GoalPlan = require('../src/modules/goals/models/goalplan');
const Goal = require('../src/modules/goals/models/goal');
const KeyResult = require('../src/modules/goals/models/keyresult');

// Explicit opt-in: never use the application's MONGODB_URI for fixtures.
const uri = process.env.GOALS_OVERVIEW_TEST_URI;
test('overview HTTP + real MongoDB authorization and contract', { skip: !uri && 'Set GOALS_OVERVIEW_TEST_URI to an empty dedicated *_test database' }, async (t) => {
  const databaseName = new URL(uri).pathname.slice(1);
  assert.match(databaseName, /^[a-zA-Z0-9_-]+_test$/, 'Integration database must end in _test');
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000, autoIndex: false });
  const created = new Map();
  let server;
  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
      for (const [Model, ids] of [...created].reverse()) await Model.deleteMany({ _id: { $in: ids } });
    } finally { await mongoose.disconnect(); }
  });
  const collections = await mongoose.connection.db.listCollections().toArray();
  for (const collection of collections) {
    assert.equal(await mongoose.connection.db.collection(collection.name).countDocuments(), 0,
      'Refusing to add fixtures to a non-empty database');
  }
  async function insert(Model, data) {
    let record;
    if ([Goal, GoalPlan].includes(Model) && data.organizationId === null) {
      // Deliberately corrupt legacy fixture bypasses today's required schema field.
      record = { ...data, _id: new mongoose.Types.ObjectId() };
      await Model.collection.insertOne(record);
    } else record = await Model.create(data);
    if (!created.has(Model)) created.set(Model, []);
    created.get(Model).push(record._id);
    return record;
  }
  const org = await insert(Organization, { name: 'Overview test', code: 'OVERVIEW' });
  const foreign = new mongoose.Types.ObjectId();
  let sequence = 0;
  async function person(role = 'employee', organizationId = org._id, extra = {}) {
    const number = ++sequence;
    const employee = await insert(Employee, { organizationId, employeeNumber: `OV-${number}`,
      firstName: `Owner${number}`, lastName: 'Test', workEmail: `owner${number}@example.test`,
      personalEmail: `private${number}@example.test`, ...extra });
    const user = await insert(User, { employee: employee._id, email: employee.workEmail, role, status: 'active' });
    return { employee, user, token: jwt.sign({ id: String(user._id), role: 'admin' }, process.env.JWT_SECRET) };
  }
  const hr = await person('hr');
  const own = await person();
  const unrelated = await person();
  const lead = await person('tech_lead');
  const manager = await person('department_manager');
  const roleOnly = await person('department_manager');
  const nullOrg = await person('employee', null);
  const foreignPerson = await person('employee', foreign);
  const report = await person('employee', org._id, { managerId: lead.employee._id });
  const legacyReport = await person('employee', null, { managerId: lead.employee._id });
  const dept = await insert(Department, { organizationId: org._id, name: 'Managed', code: 'OV-DEPT', headEmployeeId: manager.employee._id });
  const team = await insert(Team, { organizationId: org._id, name: 'Managed team', code: 'OV-TEAM', departmentId: dept._id,
    teamLeadEmployeeId: lead.employee._id });
  const member = await person('employee', org._id, { departmentId: dept._id, teamId: team._id });
  // A corrupt membership link to a foreign team must not confer visibility.
  const foreignTeam = await insert(Team, { organizationId: foreign, name: 'Foreign team', code: 'FOREIGN', departmentId: new mongoose.Types.ObjectId() });
  const badMembership = await person('employee', org._id, { teamId: foreignTeam._id });
  const plan = await insert(GoalPlan, { organizationId: org._id, name: 'First', startDate: '2027-01-01',
    endDate: '2027-06-30', status: 'active', createdBy: hr.user._id });
  const plan2 = await insert(GoalPlan, { organizationId: org._id, name: 'Second', startDate: '2027-01-01',
    endDate: '2027-06-30', status: 'active', createdBy: hr.user._id });
  const foreignPlan = await insert(GoalPlan, { organizationId: foreign, name: 'Secret plan', startDate: '2027-01-01',
    endDate: '2027-06-30', status: 'active', createdBy: hr.user._id });
  const legacyPlan = await insert(GoalPlan, { organizationId: null, name: 'Legacy plan', startDate: new Date('2027-01-01'),
    endDate: new Date('2027-06-30'), status: 'active', createdBy: hr.user._id });
  async function goal(owner, extra = {}) {
    return insert(Goal, { organizationId: org._id, planId: plan._id, title: `Goal ${++sequence}`,
      description: 'PRIVATE DESCRIPTION', level: 'individual', ownerEmployeeId: owner.employee._id,
      status: 'active', createdBy: hr.user._id, ...extra });
  }
  const ownGoals = [];
  for (let i = 0; i < 8; i++) ownGoals.push(await goal(own));
  await goal(own, { planId: plan2._id });
  await goal(unrelated);
  await goal(report);
  await goal(member);
  await goal(hr, { level: 'organization' });
  await goal(member, { level: 'team', teamId: team._id });
  await goal(hr, { level: 'team', teamId: foreignTeam._id });
  const excluded = [];
  excluded.push(await goal(nullOrg));
  excluded.push(await goal(foreignPerson));
  excluded.push(await goal(legacyReport));
  excluded.push(await goal(own, { organizationId: null }));
  excluded.push(await goal(own, { organizationId: foreign }));
  excluded.push(await goal(own, { planId: foreignPlan._id }));
  excluded.push(await goal(own, { planId: legacyPlan._id }));
  excluded.push(await goal(own, { planId: new mongoose.Types.ObjectId() }));
  excluded.push(await goal(own, { ownerEmployeeId: new mongoose.Types.ObjectId() }));
  await insert(KeyResult, { organizationId: org._id, planId: plan._id, goalId: ownGoals[7]._id,
    title: 'Measured', type: 'increase', startValue: 0, targetValue: 100, currentValue: 50, createdBy: hr.user._id });
  // A KR with mismatched tenant or Plan must never alter progress.
  for (const extra of [{ organizationId: foreign }, { planId: plan2._id }]) {
    await insert(KeyResult, { organizationId: org._id, planId: plan._id, goalId: ownGoals[7]._id,
      title: 'Invalid association', type: 'milestone', startValue: 0, targetValue: 1, currentValue: 1,
      createdBy: hr.user._id, ...extra });
  }
  server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor, query = '', options = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/goals/overview${query}`, {
      headers: actor ? { Authorization: `Bearer ${actor.token}` } : {}, ...options });
    return { response, body: await response.json() };
  }
  await t.test('actual JWT authentication and database account/employee checks', async () => {
    assert.equal((await request()).response.status, 401);
    assert.equal((await request({ token: 'invalid' })).response.status, 401);
    for (const actor of [nullOrg, foreignPerson]) assert.equal((await request(actor)).response.status, 403);
    await User.updateOne({ _id: nullOrg.user._id }, { role: 'hr' });
    assert.equal((await request(nullOrg)).response.status, 403, 'Admin capability cannot bypass null-org restriction');
    await User.updateOne({ _id: own.user._id }, { status: 'disabled' });
    assert.equal((await request(own)).response.status, 401);
    await User.updateOne({ _id: own.user._id }, { status: 'active' });
    const purpose = { token: jwt.sign({ id: String(own.user._id), purpose: 'activation' }, process.env.JWT_SECRET) };
    assert.equal((await request(purpose)).response.status, 401);
    const noEmployee = await insert(User, { email: 'unlinked@example.test', role: 'admin', status: 'active' });
    assert.equal((await request({ token: jwt.sign({ id: String(noEmployee._id) }, process.env.JWT_SECRET) })).response.status, 403);
  });
  await t.test('complete counts, multiple active Plans, selected Plan and safe response', async () => {
    const { response, body } = await request(own, `?employeeId=${unrelated.employee._id}&role=admin&limit=1`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Object.keys(body).sort(), ['data', 'success']);
    assert.equal(body.data.selectedPlanId, null);
    assert.equal(body.data.plans.length, 2);
    assert.ok(body.data.plans.every((p) => p.canViewDetails === true));
    assert.ok(body.data.plans.every((p) => p.status === 'active' && /^\d{4}-\d{2}-\d{2}$/.test(p.startDate)));
    assert.equal(body.data.summary.visibleObjectives, 10); // nine own + one organization Goal
    assert.equal(body.data.summary.myActiveGoals, 9);
    assert.equal(body.data.goals.length, 6);
    assert.equal(body.data.summary.averageVerifiedProgress, null);
    assert.equal(body.data.summary.verifiedSampleSize, 0);
    assert.deepEqual(body.data.summary.pendingDecisions, { approvals: null, verification: null, completion: null });
    assert.ok(body.data.goals.every((g) => g.verifiedProgress === null && g.approval === null && !g.canViewDetails));
    assert.ok(body.data.goals.some((g) => g.reportedProgress === 50));
    assert.ok(body.data.goals.some((g) => g.reportedProgress === 0));
    assert.equal(JSON.stringify(body).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(body).includes('private'), false);
    assert.equal(body.data.goals.some((g) => 'ownerId' in g || 'ownerEmployeeId' in g), false);
    assert.deepEqual(body.data.access, { createPlan: false, createGoal: false, proposeGoal: true,
      decisionPages: { approvals: false, verification: false, completion: false } });
    const selected = (await request(own, `?planId=${String(plan2._id).toUpperCase()}`)).body.data;
    assert.equal(selected.selectedPlanId, String(plan2._id));
    assert.equal(selected.summary.visibleObjectives, 1);
    assert.equal(selected.summary.myActiveGoals, 1);
    assert.equal(selected.plans.length, 2);
    assert.ok(selected.goals.every((g) => g.planId === String(plan2._id)));
  });
  await t.test('manager and team authority depend on real relationships', async () => {
    const cases = [[unrelated, 2], [roleOnly, 1], [lead, 4], [manager, 3], [member, 3], [badMembership, 1], [hr, 15]];
    for (const [actor, expected] of cases) {
      const { response, body } = await request(actor);
      assert.equal(response.status, 200);
      assert.equal(body.data.summary.visibleObjectives, expected, actor.employee.firstName);
      assert.equal(body.data.access.createPlan, actor === hr);
      assert.ok(body.data.goals.every((g) => !excluded.some((item) => String(item._id) === g.id)));
    }
  });
  await t.test('malformed and unavailable Plan selection, empty population, deterministic preview', async () => {
    for (const query of ['?planId=', '?planId=bad', `?planId=${plan._id}&planId=${plan2._id}`]) {
      const { response, body } = await request(own, query);
      assert.equal(response.status, 400);
      assert.equal(body.success, false);
      assert.equal('stack' in body, false);
    }
    for (const id of [foreignPlan._id, legacyPlan._id, new mongoose.Types.ObjectId()]) {
      assert.equal((await request(own, `?planId=${id}`)).response.status, 404);
    }
    const empty = (await request(unrelated, `?planId=${plan2._id}`)).body.data;
    assert.equal(empty.summary.visibleObjectives, 0);
    assert.equal(empty.summary.myActiveGoals, 0);
    assert.equal(empty.summary.averageVerifiedProgress, null);
    assert.deepEqual(empty.goals, []);
    assert.deepEqual((await request(own)).body, (await request(own)).body);
  });
  await t.test('Stage 01 leaves legacy routes unmounted and never changes stored records', async () => {
    const before = await Goal.find().sort({ _id: 1 }).lean();
    await request(hr);
    assert.deepEqual(await Goal.find().sort({ _id: 1 }).lean(), before);
    assert.equal((await request(hr, '', { method: 'POST' })).response.status, 404);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/goal-plans`);
    assert.equal(response.status, 404);
  });
  await t.test('no available Plans returns an empty dashboard rather than unavailable statistics as zero', async () => {
    await GoalPlan.deleteMany({ _id: { $in: [plan._id, plan2._id] } });
    const { response, body } = await request(own);
    assert.equal(response.status, 200);
    assert.deepEqual(body.data.plans, []);
    assert.deepEqual(body.data.goals, []);
    assert.equal(body.data.summary.visibleObjectives, 0);
    assert.equal(body.data.summary.averageVerifiedProgress, null);
    assert.equal(body.data.summary.pendingDecisions.approvals, null);
  });
});
