'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const mongoose = require('mongoose'), jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage08-isolated-integration-secret';
const app = require('../src/app');
const { createMyGoalsRepository, createTrustedAdapters } = require('../src/modules/goals/services/my-goals.repository');
const { createMyGoalsService } = require('../src/modules/goals/services/my-goals.service');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'), Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'), Team: require('../src/modules/organization/models/team'),
  GoalPlan: require('../src/modules/goals/models/goalplan'), Goal: require('../src/modules/goals/models/goal'),
  KeyResult: require('../src/modules/goals/models/keyresult'), GoalCheckIn: require('../src/modules/goals/models/goalcheckin'),
};
const { Organization, User, Employee, Department, Team, GoalPlan, Goal, KeyResult, GoalCheckIn } = models;
const uri = process.env.GOALS_MY_GOALS_TEST_URI;
test('Stage 08 real HTTP/JWT/MongoDB personal ownership, snapshots and proposal integration', {
  skip: !uri && 'Set GOALS_MY_GOALS_TEST_URI to a distinct empty replica-set *_test database',
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const name of ['GOALS_OVERVIEW_TEST_URI', 'GOALS_PLANS_TEST_URI', 'GOALS_CREATE_PLAN_TEST_URI', 'GOALS_OBJECTIVES_TEST_URI',
    'GOALS_CREATE_OBJECTIVE_TEST_URI', 'GOALS_KEY_RESULTS_TEST_URI', 'GOALS_ALIGNMENT_TEST_URI']) assert.notEqual(uri, process.env[name]);
  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 5000, monitorCommands: true });
  const topology = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(topology.setName || topology.msg === 'isdbgrid', 'Real MongoDB snapshot support required');
  let server; const created = new Map();
  t.after(async () => {
    try {
      if (server) await new Promise(resolve => server.close(resolve));
      for (const [Model, ids] of [...created].reverse()) await Model.deleteMany({ _id: { $in: [...ids] } });
    } finally { await mongoose.disconnect(); }
  });
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
    assert.equal(await mongoose.connection.db.collection(name).countDocuments(), 0, 'Refusing non-empty test database');
  }
  for (const Model of Object.values(models)) {
    await Model.createCollection();
    // Leave these two test collections unindexed to seed legacy ambiguity deliberately.
    // No application indexes or non-test databases are changed.
    if (![User, Employee].includes(Model)) await Model.createIndexes();
  }
  const remember = (Model, id) => { if (!created.has(Model)) created.set(Model, new Set()); created.get(Model).add(String(id)); };
  async function insert(Model, data) { const doc = await Model.create(data); remember(Model, doc._id); return doc; }
  const org = await insert(Organization, { name: 'Stage08', code: 'S08' }); let serial = 0;
  async function person(role = 'employee', extra = {}, reciprocal = true) {
    const n = ++serial;
    const employee = await insert(Employee, { organizationId: org._id, employeeNumber: 'S08-' + n, firstName: 'Person' + n, lastName: 'Safe',
      workEmail: 's08-' + n + '@example.test', personalEmail: 'PRIVATE@example.test', phone: 'PRIVATE-PHONE', ...extra });
    const user = await insert(User, { email: employee.workEmail, employee: employee._id, role, status: 'active' });
    if (reciprocal) await Employee.updateOne({ _id: employee._id }, { user: user._id });
    return { employee, user, auth: { id: String(user._id) }, token: jwt.sign({ id: String(user._id), role: 'admin' }, process.env.JWT_SECRET) };
  }
  const hr = await person('hr'), manager = await person('department_manager'), lead = await person('tech_lead');
  const outsider = await person(), roleOnly = await person('department_manager'), legacyLink = await person('employee', {}, false);
  const foreign = await person('employee', { organizationId: new mongoose.Types.ObjectId() }), nullOrg = await person('hr', { organizationId: null });
  const department = await insert(Department, { organizationId: org._id, name: 'Engineering', code: 'S08-D', headEmployeeId: manager.employee._id });
  const team = await insert(Team, { organizationId: org._id, name: 'Backend', code: 'S08-T', departmentId: department._id, teamLeadEmployeeId: lead.employee._id });
  await Employee.updateMany({ _id: { $in: [manager.employee._id, lead.employee._id] } }, { departmentId: department._id });
  const owner = await person('employee', { departmentId: department._id, teamId: team._id, managerId: manager.employee._id });
  const report = await person('employee', { departmentId: department._id, teamId: team._id, managerId: manager.employee._id });
  async function plan(name, extra = {}) { return insert(GoalPlan, { organizationId: org._id, name, startDate: '2027-01-01',
    endDate: '2027-06-30', status: 'active', createdBy: hr.user._id, version: 1, ...extra }); }
  const current = await plan('A Delivery'), empty = await plan('B Empty'), historic = await plan('Z Historic', { status: 'archived' });
  const foreignPlan = await plan('PRIVATE-PLAN', { organizationId: foreign.employee.organizationId });
  async function goal(extra = {}) { return insert(Goal, { organizationId: org._id, planId: current._id, title: 'Outcome ' + ++serial,
    description: 'Safe description', level: 'individual', ownerEmployeeId: owner.employee._id, standaloneReason: 'PRIVATE-REASON',
    status: 'draft', approval: 'not_submitted', aggregationMode: 'own_key_results', reportedProgress: 0, verifiedProgress: null,
    version: 1, creationMode: 'assign', createdByEmployeeId: hr.employee._id, createdBy: hr.user._id, ...extra }); }
  const root = await goal({ title: 'A Personal Organization', level: 'organization', standaloneReason: undefined, status: 'active' });
  const departmentGoal = await goal({ title: 'B Personal Department', level: 'department', departmentId: department._id,
    parentGoalId: root._id, standaloneReason: undefined, approval: 'pending' });
  const teamGoal = await goal({ title: 'C Personal Team', level: 'team', teamId: team._id, parentGoalId: departmentGoal._id,
    standaloneReason: undefined, status: 'completed' });
  const individual = await goal({ title: 'D Personal Individual', parentGoalId: teamGoal._id, standaloneReason: undefined });
  const historicParent = await goal({ title: 'Historical Team', planId: historic._id, level: 'team', teamId: team._id,
    ownerEmployeeId: lead.employee._id, status: 'cancelled' });
  const historical = await goal({ title: 'E Personal History', planId: historic._id, status: 'completed', parentGoalId: historicParent._id, standaloneReason: undefined });
  const initialOwned = [root, departmentGoal, teamGoal, individual, historical];
  const managerGoals = [];
  for (const level of ['organization', 'department', 'team', 'individual']) managerGoals.push(await goal({ title: 'Manager ' + level, level,
    ownerEmployeeId: manager.employee._id, ...(level === 'department' ? { departmentId: department._id } : {}),
    ...(level === 'team' ? { teamId: team._id } : {}) }));
  const subordinate = await goal({ ownerEmployeeId: report.employee._id, title: 'Subordinate outcome' });
  await goal({ ownerEmployeeId: outsider.employee._id, createdBy: owner.user._id, createdByEmployeeId: owner.employee._id, title: 'Delegated-only creator' });
  await goal({ ownerEmployeeId: owner.user._id, title: 'User ID is not Employee ID' });
  await goal({ organizationId: foreign.employee.organizationId, title: 'PRIVATE-FOREIGN-GOAL' });
  await goal({ planId: foreignPlan._id, title: 'PRIVATE-FOREIGN-PLAN-GOAL' });
  server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor = owner, route = '/my-goals', body, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals' + route, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
  }
  const item = (result, doc) => result.body.data.goals.find(row => row.id === String(doc._id));
  async function snapshot() {
    const result = {};
    for (const { name } of (await mongoose.connection.db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name))) {
      result[name] = await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray();
    }
    return result;
  }
  await t.test('mounted personal API returns accountable Employee Goals across all four scopes', async () => {
    const result = await request(); assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.self.id, String(owner.employee._id)); assert.notEqual(result.body.data.self.id, String(owner.user._id));
    assert.deepEqual(result.body.data.goals.map(row => row.id), initialOwned.map(doc => String(doc._id)));
    assert.ok(result.body.data.goals.every(row => row.ownerId === String(owner.employee._id)));
    assert.deepEqual(result.body.data.summary, { total: 5, active: 1, completed: 2, pendingApproval: 1 });
    assert.equal(result.cache, 'private, no-store'); assert.equal(result.body.data.access.proposeGoal, true);
  });
  await t.test('managers see only their own Goals, excluding reports, unrelated and delegated-only outcomes', async () => {
    const result = await request(manager); assert.equal(result.status, 200);
    assert.deepEqual(new Set(result.body.data.goals.map(row => row.id)), new Set(managerGoals.map(doc => String(doc._id))));
    assert.equal(result.body.data.summary.total, 4); assert.equal(item(result, subordinate), undefined);
    assert.equal((await request(roleOnly)).body.data.summary.total, 0);
    assert.equal((await request(owner, '/my-goals?search=Delegated-only')).body.data.pagination.total, 0);
  });
  await t.test('foreign organization/Plans and client User IDs cannot enter ownership results or Plan choices', async () => {
    const result = await request();
    assert.equal(JSON.stringify(result.body).includes('PRIVATE'), false);
    assert.equal(result.body.data.plans.some(plan => plan.id === String(foreignPlan._id)), false);
    assert.equal((await request(owner, '/my-goals?search=User%20ID')).body.data.pagination.total, 0);
    assert.ok(result.body.data.plans.some(plan => plan.id === String(empty._id)));
  });
  await t.test('JWT authentication and current database role/status, organization and reciprocal identity are enforced', async () => {
    assert.equal((await request(null)).status, 401); assert.equal((await request(foreign)).status, 403); assert.equal((await request(nullOrg)).status, 403);
    const tokenFor = claims => ({ token: jwt.sign(claims, process.env.JWT_SECRET) });
    assert.equal((await request(tokenFor({ id: String(owner.user._id), purpose: 'activation' }))).status, 401);
    const unlinked = await insert(User, { email: 'unlinked-s08@example.test', role: 'admin', status: 'active' });
    assert.equal((await request(tokenFor({ id: String(unlinked._id), role: 'admin' }))).status, 403);
    await User.updateOne({ _id: owner.user._id }, { status: 'disabled' });
    try { assert.equal((await request()).status, 401); } finally { await User.updateOne({ _id: owner.user._id }, { status: 'active' }); }
    await Employee.updateOne({ _id: owner.employee._id }, { user: new mongoose.Types.ObjectId() });
    try { assert.equal((await request()).status, 403); } finally { await Employee.updateOne({ _id: owner.employee._id }, { user: owner.user._id }); }
    await Organization.updateOne({ _id: org._id }, { status: 'inactive' });
    try { assert.equal((await request()).status, 403); } finally { await Organization.updateOne({ _id: org._id }, { status: 'active' }); }
    assert.equal((await request(legacyLink)).status, 200, 'Canonical unique User.employee mapping remains compatible without reciprocal link');
  });
  await t.test('actual ambiguous legacy mappings fail closed without relying on unique indexes', async () => {
    const duplicate = await insert(User, { email: 'duplicate-s08@example.test', employee: owner.employee._id, status: 'disabled', role: 'employee' });
    try { assert.equal((await request()).status, 403); } finally { await User.deleteOne({ _id: duplicate._id }); }
    await Employee.updateOne({ _id: outsider.employee._id }, { user: owner.user._id });
    try { assert.equal((await request()).status, 403); } finally { await Employee.updateOne({ _id: outsider.employee._id }, { user: outsider.user._id }); }
    assert.equal((await request()).status, 200);
  });
  await t.test('strict query allowlist and missing/inaccessible Plan responses are safe and indistinguishable', async () => {
    const missing = await request(owner, '/my-goals?planId=' + new mongoose.Types.ObjectId());
    const denied = await request(owner, '/my-goals?planId=' + foreignPlan._id);
    assert.equal(missing.status, 404); assert.equal(denied.status, 404); assert.deepEqual(missing.body, denied.body);
    for (const query of ['ownerId=' + owner.employee._id, 'employeeId=' + owner.employee._id, 'organizationId=' + org._id,
      'role=admin', 'scope=individual', 'planId=bad', 'planId=all', 'planId[$ne]=null', 'page=0', 'page=10001', 'limit=51',
      'search=' + 'a'.repeat(161), 'status=deleted', 'status=active&status=draft']) {
      const result = await request(owner, '/my-goals?' + query); assert.equal(result.status, 400, query); assert.equal(result.body.code, 'INVALID_QUERY');
    }
    assert.equal((await request(owner, '/my-goals?planId=')).status, 200);
  });
  await t.test('database filtering/pagination never changes full personal summaries; search is literal', async () => {
    const full = await request(), filtered = await request(owner, '/my-goals?status=active&limit=1');
    assert.deepEqual(filtered.body.data.summary, full.body.data.summary); assert.equal(filtered.body.data.pagination.total, 1);
    assert.equal(filtered.body.data.goals.length, 1);
    const currentOnly = await request(owner, '/my-goals?planId=' + current._id);
    assert.deepEqual(currentOnly.body.data.summary, full.body.data.summary); assert.equal(currentOnly.body.data.pagination.total, 4);
    const out = await request(owner, '/my-goals?page=10000'); assert.deepEqual(out.body.data.goals, []); assert.equal(out.body.data.pagination.total, 5);
    assert.equal((await request(owner, '/my-goals?search=.*')).body.data.pagination.total, 0);
  });
  await t.test('stable binary title/ID pagination supports duplicate titles and literal special characters', async () => {
    const one = await goal({ title: 'Tie [literal].*' }), two = await goal({ title: 'Tie [literal].*' });
    const query = '/my-goals?search=' + encodeURIComponent('Tie [literal].*') + '&limit=1';
    const a = await request(owner, query), b = await request(owner, query + '&page=2');
    assert.equal(a.body.data.pagination.total, 2);
    assert.deepEqual([a.body.data.goals[0].id, b.body.data.goals[0].id], [String(one._id), String(two._id)].sort());
  });
  await t.test('ownership is intersected with access; listing/detail differences preserve the existing policies', async () => {
    const otherDepartment = await insert(Department, { organizationId: org._id, name: 'Other', code: 'S08-O' });
    const otherTeam = await insert(Team, { organizationId: org._id, name: 'Other', code: 'S08-O', departmentId: otherDepartment._id });
    const restricted = await goal({ level: 'team', teamId: otherTeam._id, title: 'Restricted owned team' });
    assert.equal(item(await request(owner, '/my-goals?search=Restricted'), restricted), undefined);
    await Team.updateOne({ _id: team._id }, { status: 'inactive' });
    try {
      const result = await request(owner, '/my-goals?search=C%20Personal%20Team');
      assert.equal(result.status, 200); assert.equal(item(result, teamGoal).canViewDetails, false);
    } finally { await Team.updateOne({ _id: team._id }, { status: 'active' }); }
  });
  await t.test('authorized parent context survives historical Plan/Goal status and current membership changes', async () => {
    await Team.updateOne({ _id: team._id }, { teamLeadEmployeeId: outsider.employee._id });
    await Employee.updateOne({ _id: lead.employee._id }, { departmentId: null });
    try {
      const result = await request(owner, '/my-goals?planId=' + historic._id);
      assert.equal(result.status, 200); assert.equal(item(result, historical).alignment, 'aligned');
      assert.deepEqual(item(result, historical).parent, { id: String(historicParent._id), title: historicParent.title });
      assert.equal(item(result, historical).planStatus, 'archived');
    } finally {
      await Team.updateOne({ _id: team._id }, { teamLeadEmployeeId: lead.employee._id });
      await Employee.updateOne({ _id: lead.employee._id }, { departmentId: department._id });
    }
  });
  await t.test('hidden, cross-Plan, self and same-scope parent relationships never expose raw links', async () => {
    const hiddenDepartment = await insert(Department, { organizationId: org._id, name: 'Hidden', code: 'S08-H' });
    const hiddenTeam = await insert(Team, { organizationId: org._id, name: 'Hidden', code: 'S08-H', departmentId: hiddenDepartment._id });
    const hidden = await goal({ title: 'PRIVATE-PARENT', level: 'team', teamId: hiddenTeam._id, ownerEmployeeId: outsider.employee._id });
    const hiddenChild = await goal({ title: 'Parent privacy child', parentGoalId: hidden._id, standaloneReason: undefined });
    const sameScope = await goal({ title: 'Parent same scope', parentGoalId: individual._id });
    const crossPlan = await goal({ title: 'Parent cross Plan', parentGoalId: historicParent._id });
    const self = await goal({ title: 'Parent self' }); await Goal.collection.updateOne({ _id: self._id }, { $set: { parentGoalId: self._id } });
    const result = await request(owner, '/my-goals?search=Parent&limit=50');
    for (const doc of [hiddenChild, sameScope, crossPlan, self]) { assert.equal(item(result, doc).parent, null); assert.equal(item(result, doc).alignment, 'unavailable'); }
    assert.equal(JSON.stringify(result.body).includes(String(hidden._id)), false); assert.equal(JSON.stringify(result.body).includes('PRIVATE'), false);
  });
  await t.test('Goal queries are policy-scoped before retrieval; no whole-Plan ancestor loading', async () => {
    const commands = [], client = mongoose.connection.getClient();
    const listen = event => { if (event.command.aggregate === Goal.collection.name || event.command.find === Goal.collection.name) commands.push(event.command); };
    client.on('commandStarted', listen);
    try { assert.equal((await request(owner, '/my-goals?search=D%20Personal')).status, 200); } finally { client.off('commandStarted', listen); }
    assert.equal(commands.length, 2); assert.ok(commands.every(command => command.aggregate && command.lsid));
    const first = commands[0].pipeline[0].$match.$and[0];
    assert.equal(String(first.ownerEmployeeId), String(owner.employee._id)); assert.equal(String(first.organizationId), String(org._id));
    assert.ok(commands[1].pipeline[0].$match.$and[0].$or); assert.ok(commands[1].pipeline[0].$match.$and[1]._id.$in.length <= 6);
    assert.equal(JSON.stringify(commands).includes('$graphLookup'), false);
  });
  await t.test('KR definitions reuse Stage 06: baseline is not an actual; no verification or private measurement payload', async () => {
    const target = await goal({ title: 'Measurement projection' });
    const definition = { title: 'Deliver APIs', type: 'increase', baseline: 0, target: 10, unit: 'APIs', evidenceRequired: true, expectedVersion: 1 };
    const add = await request(owner, '/objectives/' + target._id + '/key-results', definition);
    assert.equal(add.status, 201, JSON.stringify(add.body));
    const keyId = new mongoose.Types.ObjectId(add.body.data.keyResults[0].id); remember(KeyResult, keyId);
    const before = await request(owner, '/my-goals?search=Measurement%20projection');
    assert.equal(item(before, target).approval, 'not_submitted'); assert.equal(item(before, target).keyResults[0].reportedActual, null);
    assert.equal(item(before, target).keyResults[0].reportedProgress, 0); assert.equal(item(before, target).reportedProgress, 0);
    const checkId = new mongoose.Types.ObjectId(); remember(GoalCheckIn, checkId);
    await GoalCheckIn.collection.insertOne({ _id: checkId, organizationId: org._id, planId: current._id, goalId: target._id, keyResultId: keyId,
      sequence: 1, previousValue: 0, value: 4, note: 'PRIVATE-HISTORY', evidenceLinks: ['PRIVATE-EVIDENCE'], updatedBy: owner.user._id });
    await KeyResult.updateOne({ _id: keyId }, { currentValue: 4, checkInCount: 1 });
    const after = await request(owner, '/my-goals?search=Measurement%20projection'), detail = await request(owner, '/objectives/' + target._id);
    const personal = item(after, target);
    assert.equal(personal.reportedProgress, detail.body.data.reportedProgress); assert.equal(personal.reportedProgress, 40);
    assert.equal(personal.keyResults[0].reportedActual, 4); assert.equal(personal.keyResults[0].verifiedActual, null);
    assert.equal(personal.verifiedProgress, null); assert.equal(personal.keyResults[0].verifiedProgress, null);
    assert.equal(JSON.stringify(after.body).includes('PRIVATE'), false); assert.equal('hasCheckIns' in personal.keyResults[0], false);
    assert.equal('canEdit' in personal.keyResults[0], false);
  });
  await t.test('KR relationships, unsupported definitions and orphan history never produce a partial claimed summary', async () => {
    const target = await goal({ title: 'Unsupported KR summary' });
    const invalid = await insert(KeyResult, { organizationId: org._id, planId: current._id, goalId: target._id, title: 'Legacy missing evidence policy',
      type: 'increase', startValue: 0, targetValue: 10, currentValue: 0, checkInCount: 0, unit: 'APIs', createdBy: hr.user._id });
    assert.ok(invalid); let result = await request(owner, '/my-goals?search=Unsupported%20KR');
    assert.equal(item(result, target).keyResults, null); assert.equal(item(result, target).reportedProgress, null);
    const emptyTarget = await goal({ title: 'No permitted KRs' });
    await insert(KeyResult, { organizationId: foreign.employee.organizationId, planId: current._id, goalId: emptyTarget._id, title: 'PRIVATE-FOREIGN-KR',
      type: 'increase', startValue: 0, targetValue: 10, currentValue: 7, evidenceRequired: true, unit: 'APIs', createdBy: hr.user._id });
    await insert(KeyResult, { organizationId: org._id, planId: historic._id, goalId: emptyTarget._id, title: 'PRIVATE-WRONG-PLAN-KR',
      type: 'increase', startValue: 0, targetValue: 10, currentValue: 7, evidenceRequired: true, unit: 'APIs', createdBy: hr.user._id });
    result = await request(owner, '/my-goals?search=No%20permitted'); assert.deepEqual(item(result, emptyTarget).keyResults, []);
    assert.equal(JSON.stringify(result.body).includes('PRIVATE'), false);
    const orphanId = new mongoose.Types.ObjectId(); remember(GoalCheckIn, orphanId);
    await GoalCheckIn.collection.insertOne({ _id: orphanId, organizationId: org._id, planId: current._id, goalId: emptyTarget._id,
      keyResultId: new mongoose.Types.ObjectId(), sequence: 1, value: 1, previousValue: 0, updatedBy: hr.user._id });
    result = await request(owner, '/my-goals?search=No%20permitted'); assert.equal(item(result, emptyTarget).keyResults, null);
  });
  await t.test('legacy approval and progress remain unavailable instead of fabricated zero or verification', async () => {
    const legacy = await insert(Goal, { organizationId: org._id, planId: current._id, title: 'Legacy personal', level: 'individual',
      ownerEmployeeId: owner.employee._id, standaloneReason: 'Independent', createdBy: hr.user._id });
    await Goal.collection.updateOne({ _id: legacy._id }, { $set: { progress: 88, verifiedProgress: 99, approval: 'approved' } });
    const result = await request(owner, '/my-goals?search=Legacy%20personal');
    assert.equal(item(result, legacy).reportedProgress, null); assert.equal(item(result, legacy).verifiedProgress, null);
    assert.equal(item(result, legacy).approval, null); assert.equal(result.body.data.summary.pendingApproval, null);
    assert.deepEqual(item(result, legacy).keyResults, []);
    const noGoals = await request(roleOnly); assert.equal(noGoals.body.data.summary.pendingApproval, 0);
  });
  await t.test('proposal capability requires an eligible Plan and current Stage 05 individual eligibility', async () => {
    const plans = await GoalPlan.find({ organizationId: org._id }).select('_id status').lean();
    await GoalPlan.updateMany({ organizationId: org._id }, { status: 'closed' });
    try { assert.equal((await request()).body.data.access.proposeGoal, false); } finally {
      for (const doc of plans) await GoalPlan.updateOne({ _id: doc._id }, { status: doc.status });
    }
    const invalidMembership = await person('employee', { teamId: new mongoose.Types.ObjectId() });
    const denied = await request(invalidMembership); assert.equal(denied.status, 200); assert.equal(denied.body.data.access.proposeGoal, false);
    assert.equal((await request()).body.data.access.proposeGoal, true);
  });
  await t.test('Stage 05 self-proposal retains its writer, rejects overrides and appears only in the accountable personal list', async () => {
    const count = await KeyResult.countDocuments(), input = { mode: 'propose', planId: String(current._id), scope: 'individual',
      title: 'Stage08 personal proposal', description: 'Save only a draft', standaloneReason: 'Independent personal outcome' };
    for (const patch of [{ ownerId: String(owner.employee._id) }, { ownerId: null }, { scope: 'team', teamId: String(team._id) },
      { organizationId: String(org._id) }, { status: 'active' }]) {
      assert.equal((await request(owner, '/objectives', { ...input, ...patch })).status, 400);
    }
    const response = await request(owner, '/objectives', input); assert.equal(response.status, 201, JSON.stringify(response.body));
    const saved = response.body.data; remember(Goal, saved.id); assert.equal(saved.ownerId, String(owner.employee._id));
    assert.equal(saved.status, 'draft'); assert.equal(saved.approval, 'not_submitted'); assert.equal(saved.aggregationMode, 'own_key_results');
    assert.equal(saved.reportedProgress, 0); assert.equal(saved.verifiedProgress, null); assert.equal(await KeyResult.countDocuments(), count);
    const mine = await request(owner, '/my-goals?search=Stage08%20personal%20proposal');
    assert.equal(mine.body.data.goals[0].id, saved.id); assert.deepEqual(mine.body.data.goals[0].keyResults, []);
    assert.equal((await request(manager, '/my-goals?search=Stage08%20personal%20proposal')).body.data.pagination.total, 0);
  });
  await t.test('read snapshot remains consistent through concurrent account, Plan, Goal and population changes', async () => {
    const before = await request(), adapters = createTrustedAdapters(), original = adapters.loadPersonalContext;
    adapters.loadPersonalContext = async (...args) => {
      const ctx = await original(...args);
      await User.updateOne({ _id: owner.user._id }, { status: 'disabled' });
      await GoalPlan.updateOne({ _id: current._id }, { name: 'Concurrent Plan', status: 'closed' });
      await Goal.updateOne({ _id: root._id }, { title: 'Concurrent Goal' });
      await goal({ title: 'Concurrent inserted Goal' });
      return ctx;
    };
    try {
      const data = await createMyGoalsService(createMyGoalsRepository(adapters)).list(owner.auth, { limit: '50' });
      const visible = data.goals.find(row => row.id === String(root._id));
      assert.equal(visible.title, root.title); assert.equal(visible.planTitle, current.name); assert.equal(visible.planStatus, 'active');
      assert.equal(data.summary.total, before.body.data.summary.total); assert.equal((await request()).status, 401);
    } finally {
      await User.updateOne({ _id: owner.user._id }, { status: 'active' });
      await GoalPlan.updateOne({ _id: current._id }, { name: current.name, status: 'active' });
      await Goal.updateOne({ _id: root._id }, { title: root.title });
    }
  });
  await t.test('malformed owned relationship fails closed without leaking stored values or repairing data', async () => {
    const malformed = await goal({ title: 'Malformed personal' });
    await Goal.collection.updateOne({ _id: malformed._id }, { $set: { parentGoalId: 'PRIVATE-MALFORMED' } });
    try {
      const before = await snapshot(), result = await request(owner, '/my-goals?search=Malformed%20personal');
      assert.equal(result.status, 500); assert.equal(result.body.code, 'INVALID_GOAL_DATA');
      assert.equal(JSON.stringify(result.body).includes('PRIVATE'), false); assert.deepEqual(await snapshot(), before);
    } finally { await Goal.collection.updateOne({ _id: malformed._id }, { $set: { parentGoalId: null } }); }
  });
  await t.test('every successful GET and denial leaves all documents, versions and locks unchanged', async () => {
    const before = await snapshot();
    for (const actor of [owner, manager, lead, outsider, roleOnly, legacyLink, foreign, nullOrg, null]) await request(actor);
    await request(owner, '/my-goals?ownerId=' + owner.employee._id);
    await request(owner, '/my-goals?planId=' + new mongoose.Types.ObjectId());
    assert.deepEqual(await snapshot(), before);
    for (const method of ['POST', 'PATCH', 'DELETE']) assert.equal((await request(owner, '/my-goals', undefined, method)).status, 404);
  });
  await t.test('production database pagination and complete personal counts support more than 2000 Goals', async () => {
    const bulkOwner = await person(), docs = Array.from({ length: 2105 }, (_, index) => ({
      _id: new mongoose.Types.ObjectId(), organizationId: org._id, planId: current._id, ownerEmployeeId: bulkOwner.employee._id,
      title: 'Bulk ' + String(index).padStart(4, '0'), description: '', level: 'individual', standaloneReason: 'Independent',
      status: index < 2000 ? 'active' : 'completed', createdBy: hr.user._id,
    }));
    for (const doc of docs) remember(Goal, doc._id); await Goal.collection.insertMany(docs);
    const first = await request(bulkOwner), filtered = await request(bulkOwner, '/my-goals?status=completed&limit=50');
    assert.equal(first.status, 200); assert.equal(first.body.data.goals.length, 6);
    assert.equal(first.body.data.summary.total, 2105); assert.equal(first.body.data.pagination.total, 2105);
    assert.equal(first.body.data.summary.active, 2000); assert.equal(first.body.data.summary.completed, 105);
    assert.equal(filtered.body.data.goals.length, 50); assert.equal(filtered.body.data.pagination.total, 105);
    assert.equal(filtered.body.data.summary.total, 2105); assert.equal(filtered.body.data.summary.pendingApproval, null);
  });
});
