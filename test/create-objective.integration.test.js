const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'create-objective-integration-secret';
const app = require('../src/app');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'), Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'), Team: require('../src/modules/organization/models/team'),
  GoalPlan: require('../src/modules/goals/models/goalplan'), Goal: require('../src/modules/goals/models/goal'),
};
const { Organization, Employee, User, Department, Team, GoalPlan, Goal } = models;
const { createContextLoader, createObjectiveRepository } = require('../src/modules/goals/services/create-objective.repository');
const { createAuthorizedWrite } = require('../src/modules/goals/services/create-objective.guard');
const { createObjectiveService } = require('../src/modules/goals/services/create-objective.service');
const uri = process.env.GOALS_CREATE_OBJECTIVE_TEST_URI;

test('Stage 05 actual JWT/HTTP persistence, authorization and replica-set write conflicts', {
  skip: !uri && 'Set GOALS_CREATE_OBJECTIVE_TEST_URI to an empty dedicated replica-set *_test database',
}, async (t) => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const key of ['GOALS_OBJECTIVES_TEST_URI', 'GOALS_PLANS_TEST_URI', 'GOALS_OVERVIEW_TEST_URI', 'GOALS_CREATE_PLAN_TEST_URI']) {
    assert.notEqual(uri, process.env[key], 'Each suite requires its own dedicated database');
  }
  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  await require('./fixtures/history-test-context').install(t);
  const topology = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(topology.setName || topology.msg === 'isdbgrid', 'Stage 05 requires real transaction support');
  const created = new Map(); let server;
  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
      for (const [Model, ids] of [...created].reverse()) await Model.deleteMany({ _id: { $in: ids } });
    } finally { await mongoose.disconnect(); }
  });
  for (const collection of await mongoose.connection.db.listCollections().toArray()) {
    assert.equal(await mongoose.connection.db.collection(collection.name).countDocuments(), 0, 'Refusing a non-empty test database');
  }
  for (const Model of Object.values(models)) { await Model.createCollection(); await Model.createIndexes(); }
  const insert = async (Model, data) => {
    const doc = await Model.create(data);
    if (!created.has(Model)) created.set(Model, []);
    created.get(Model).push(doc._id);
    return doc;
  };
  const rememberGoal = (key) => {
    if (!created.has(Goal)) created.set(Goal, []);
    created.get(Goal).push(new mongoose.Types.ObjectId(key));
  };
  const org = await insert(Organization, { name: 'Stage 05 test', code: 'S05' });
  let sequence = 0;
  const token = (user, extra = {}) => jwt.sign({ id: String(user._id), role: 'admin', ...extra }, process.env.JWT_SECRET);
  async function person(role = 'employee', extra = {}) {
    const n = ++sequence;
    const employee = await insert(Employee, { organizationId: org._id, employeeNumber: `S05-${n}`,
      firstName: `Owner${n}`, lastName: 'Test', workEmail: `stage05-${n}@example.test`, personalEmail: 'PRIVATE@example.test', ...extra });
    const user = await insert(User, { employee: employee._id, email: employee.workEmail, role, status: 'active' });
    await Employee.updateOne({ _id: employee._id }, { user: user._id });
    return { employee, user, token: token(user) };
  }
  const hr = await person('hr'), manager = await person('department_manager'), lead = await person('tech_lead');
  const roleOnly = await person('department_manager'), outsider = await person(), nullOrg = await person('admin', { organizationId: null });
  const foreign = await person('admin', { organizationId: new mongoose.Types.ObjectId() });
  const dep = await insert(Department, { organizationId: org._id, name: 'Engineering', code: 'S05-D', headEmployeeId: manager.employee._id });
  const otherDep = await insert(Department, { organizationId: org._id, name: 'Other', code: 'S05-OTHER' });
  const team = await insert(Team, { organizationId: org._id, name: 'API team', code: 'S05-T', departmentId: dep._id, teamLeadEmployeeId: lead.employee._id });
  const owner = await person('employee', { departmentId: dep._id, teamId: team._id, managerId: lead.employee._id });
  const disabled = await person(); await User.updateOne({ _id: disabled.user._id }, { status: 'disabled' });
  await Employee.updateMany({ _id: { $in: [manager.employee._id, lead.employee._id] } }, { departmentId: dep._id });
  const plan = await insert(GoalPlan, { organizationId: org._id, name: 'Delivery', createdBy: hr.user._id,
    startDate: new Date('2027-01-01'), endDate: new Date('2027-06-30'), status: 'active' });
  const otherPlan = await insert(GoalPlan, { organizationId: org._id, name: 'Other Plan', createdBy: hr.user._id,
    startDate: new Date('2027-01-01'), endDate: new Date('2027-06-30'), status: 'draft' });
  const legacy = await insert(Goal, { organizationId: org._id, planId: plan._id, title: 'Legacy objective', level: 'individual',
    ownerEmployeeId: outsider.employee._id, createdBy: hr.user._id });
  const legacyBefore = await Goal.collection.findOne({ _id: legacy._id });
  server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const request = async (actor, path, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/goals${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}) },
      ...(body === undefined || method === 'GET' ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (response.status === 201 && result.data?.id) rememberGoal(result.data.id);
    return { status: response.status, response, body: result };
  };
  const body = { mode: 'assign', planId: String(plan._id), scope: 'individual', ownerId: String(owner.employee._id),
    title: ' Build API ', standaloneReason: 'No eligible parent yet' };
  const reject = async (actor, data, status) => {
    const before = await Goal.countDocuments();
    const result = await request(actor, '/objectives', data);
    assert.equal(result.status, status, JSON.stringify(data));
    assert.equal(result.body.success === true, false);
    assert.equal('stack' in result.body, false);
    assert.equal(await Goal.countDocuments(), before);
    return result;
  };
  let organizationGoal, departmentGoal, teamGoal, individualGoal, proposal;
  await t.test('JWT, current account status and explicit company Employee mapping', async () => {
    await reject(null, body, 401);
    await reject({ token: 'invalid' }, body, 401);
    await reject({ token: token(hr.user, { purpose: 'activation' }) }, body, 401);
    await reject(disabled, body, 401);
    for (const actor of [nullOrg, foreign, outsider, roleOnly]) await reject(actor, body, 403);
    const unlinked = await insert(User, { email: 'unlinked-s05@example.test', role: 'admin', status: 'active' });
    await reject({ token: token(unlinked) }, body, 403);
  });
  await t.test('four scopes persist only drafts and audit fields use distinct User and Employee IDs', async () => {
    const { standaloneReason, ...base } = body;
    const create = async (actor, data) => {
      const result = await request(actor, '/objectives', data);
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.equal(result.response.headers.get('cache-control'), 'private, no-store');
      const row = result.body.data;
      const stored = await Goal.collection.findOne({ _id: new mongoose.Types.ObjectId(row.id) });
      assert.equal(stored.title, 'Build API'); assert.equal(stored.status, 'draft');
      assert.equal(stored.completionRevision,0);assert.equal(stored.currentCompletionRequestId,null);assert.equal(stored.confirmedCompletionId,null);assert.equal(stored.completedAt,null);
      assert.equal(stored.approval, 'not_submitted'); assert.equal(stored.checkInRevision, 0); assert.equal(stored.version, 1);
      assert.equal(stored.aggregationMode, 'own_key_results'); assert.equal(stored.reportedProgress, 0);
      assert.equal(stored.verifiedProgress, null); assert.equal(row.canViewDetails, true);
      assert.equal(String(stored.createdBy), String(actor.user._id));
      assert.equal(String(stored.createdByEmployeeId), String(actor.employee._id));
      assert.notEqual(String(stored.ownerEmployeeId), String(owner.user._id));
      assert.equal('scope' in stored, false); assert.equal('ownerId' in stored, false);
      return row;
    };
    organizationGoal = await create(hr, { ...base, scope: 'organization', ownerId: String(hr.employee._id) });
    departmentGoal = await create(manager, { ...base, scope: 'department', departmentId: String(dep._id), parentId: organizationGoal.id });
    teamGoal = await create(lead, { ...base, scope: 'team', teamId: String(team._id), parentId: departmentGoal.id });
    individualGoal = await create(lead, { ...base, parentId: teamGoal.id });
  });
  await t.test('self-proposal derives owner and rejects explicit overrides', async () => {
    const { ownerId, ...base } = body;
    const result = await request(owner, '/objectives', { ...base, mode: 'propose' });
    assert.equal(result.status, 201); proposal = result.body.data;
    assert.equal(proposal.ownerId, String(owner.employee._id));
    assert.equal((await Goal.findById(proposal.id)).creationMode, 'propose');
    await reject(owner, { ...body, mode: 'propose' }, 400);
  });
  await t.test('creation options expose only authorized selections, safe names and eligible parents', async () => {
    const query = `/objectives/creation-options?mode=propose&planId=${plan._id}&scope=individual`;
    const result = await request(owner, query);
    assert.equal(result.status, 200);
    const options = result.body.data;
    assert.deepEqual(options.access, { assign: false, propose: true });
    assert.deepEqual(options.scopes.map((row) => row.id), ['individual']);
    assert.deepEqual(options.owners.map((row) => row.id), [String(owner.employee._id)]);
    assert.deepEqual(options.parents.map((row) => row.id).sort(), [organizationGoal.id, departmentGoal.id, teamGoal.id].sort());
    for (const secret of ['PRIVATE', 'workEmail', 'personalEmail', 'role', 'organizationId', 'createdBy']) assert.equal(JSON.stringify(options).includes(secret), false);
    const unavailable = (await request(owner, `/objectives/creation-options?mode=propose&planId=${new mongoose.Types.ObjectId()}&scope=individual`)).body.data;
    assert.deepEqual(unavailable.scopes, []); assert.deepEqual(unavailable.parents, []);
    assert.equal((await request(roleOnly, '/objectives/creation-options?mode=assign')).status, 403);
    for (const query of ['mode=assign&scope=team&scope=individual', 'mode=assign&role=admin', 'mode=assign&planId[bad]=x', 'mode=assign&ownerId=bad']) {
      assert.equal((await request(hr, `/objectives/creation-options?${query}`)).status, 400);
    }
  });
  await t.test('unknown lifecycle/identity fields and invalid text, units and standalones never write', async () => {
    for (const key of ['organizationId', 'createdBy', 'createdByEmployeeId', 'role', 'status', 'approval', 'version', '__v',
      'reportedProgress', 'verifiedProgress', 'aggregationMode', 'progress', 'ownerEmployeeId', 'parentIds']) await reject(hr, { ...body, [key]: 'spoof' }, 400);
    for (const patch of [{ title: '' }, { title: 'x'.repeat(161) }, { description: null }, { description: 'x'.repeat(2001) },
      { ownerId: null }, { scope: 'toString' }, { scope: 'department' }, { scope: 'team' }, { teamId: String(team._id) },
      { standaloneReason: '' }, { standaloneReason: 'x'.repeat(1001) }, { parentId: organizationGoal.id }]) await reject(hr, { ...body, ...patch }, 400);
  });
  await t.test('assignment, selected unit membership and active owner eligibility are rechecked', async () => {
    await reject(lead, { ...body, ownerId: String(outsider.employee._id) }, 403);
    await reject(hr, { ...body, ownerId: String(disabled.employee._id) }, 403);
    await reject(hr, { ...body, scope: 'team', teamId: String(team._id), ownerId: String(outsider.employee._id) }, 403);
    await reject(hr, { ...body, scope: 'department', departmentId: String(dep._id), ownerId: String(outsider.employee._id) }, 403);
    await User.updateOne({ _id: lead.user._id }, { role: 'employee' });
    try { await reject(lead, body, 403); } finally { await User.updateOne({ _id: lead.user._id }, { role: 'tech_lead' }); }
  });
  await t.test('all permitted skipped levels work, while same scope and cross Plan alignment fail', async () => {
    const { standaloneReason, ...base } = body;
    for (const parentId of [organizationGoal.id, departmentGoal.id]) assert.equal((await request(hr, '/objectives', { ...base, parentId })).status, 201);
    assert.equal((await request(hr, '/objectives', { ...base, scope: 'team', teamId: String(team._id), parentId: organizationGoal.id })).status, 201);
    await reject(hr, { ...base, parentId: individualGoal.id }, 403);
    await reject(hr, { ...base, scope: 'team', teamId: String(team._id), parentId: teamGoal.id }, 403);
    await reject(hr, { ...base, planId: String(otherPlan._id), parentId: organizationGoal.id }, 403);
    const foreignParent = await insert(Goal, { organizationId: new mongoose.Types.ObjectId(), planId: plan._id, level: 'organization',
      ownerEmployeeId: hr.employee._id, title: 'SECRET foreign parent', createdBy: hr.user._id });
    await reject(hr, { ...base, parentId: String(foreignParent._id) }, 403);
  });
  await t.test('completed/cancelled parents, closed/archived Plans, invalid ancestry and wrong units fail', async () => {
    const { standaloneReason, ...base } = body;
    for (const status of ['completed', 'cancelled']) {
      await Goal.updateOne({ _id: teamGoal.id }, { status });
      await reject(hr, { ...base, parentId: teamGoal.id }, 409);
    }
    await Goal.updateOne({ _id: teamGoal.id }, { status: 'draft' });
    for (const status of ['closed', 'archived']) {
      await GoalPlan.updateOne({ _id: plan._id }, { status }); await reject(hr, body, 409);
    }
    await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' });
    for (const patch of [{ parentGoalId: new mongoose.Types.ObjectId() }, { parentGoalId: new mongoose.Types.ObjectId(teamGoal.id) }]) {
      await Goal.collection.updateOne({ _id: new mongoose.Types.ObjectId(departmentGoal.id) }, { $set: patch });
      await reject(hr, { ...base, parentId: teamGoal.id }, 403);
    }
    await Goal.collection.updateOne({ _id: new mongoose.Types.ObjectId(departmentGoal.id) }, { $set: { parentGoalId: new mongoose.Types.ObjectId(organizationGoal.id) } });
    await Employee.updateOne({ _id: owner.employee._id }, { departmentId: otherDep._id });
    try { await reject(hr, { ...base, parentId: teamGoal.id }, 403); } finally { await Employee.updateOne({ _id: owner.employee._id }, { departmentId: dep._id }); }
  });
  await t.test('created rows and initial approval agree across UI 01, 02 and 04 without private data', async () => {
    const listed = (await request(owner, `/objectives?planId=${plan._id}&limit=100`)).body.data;
    for (const receipt of [organizationGoal, departmentGoal, teamGoal, individualGoal, proposal]) {
      const row = listed.objectives.find((row) => row.id === receipt.id);
      assert.ok(row, receipt.scope); assert.equal(row.approval, 'not_submitted');
      for (const key of Object.keys(row)) assert.deepEqual(row[key], receipt[key], key);
    }
    const overview = (await request(owner, `/overview?planId=${plan._id}`)).body.data;
    const detail = (await request(owner, `/plans/${plan._id}`)).body.data;
    assert.equal(overview.summary.visibleObjectives, listed.pagination.total);
    assert.equal(detail.visibleObjectives, listed.pagination.total);
    assert.equal(overview.summary.myActiveGoals, 0);
    assert.equal(overview.summary.averageVerifiedProgress, null);
    assert.deepEqual(listed.access, { createGoal: false, proposeGoal: true });
    const filtered = (await request(owner, `/objectives?approval=not_submitted&limit=100`)).body.data;
    assert.ok(filtered.objectives.some((row) => row.id === proposal.id));
    assert.equal((await request(outsider, '/objectives?approval=unavailable')).body.data.objectives.some((row) => row.id === String(legacy._id)), true);
    assert.equal((await request(outsider, '/objectives?scope=department')).body.data.pagination.total, 0);
    assert.deepEqual(await Goal.collection.findOne({ _id: legacy._id }), legacyBefore);
  });
  const loader = createContextLoader(models);
  const buildService = (load = loader, insertModel = Goal) => createObjectiveService({ repository: createObjectiveRepository({
    Goal: insertModel, loadContext: load, guardedWrite: createAuthorizedWrite({ models, loadAuthorizedContext: load }),
  }) });
  async function raced(actor, data, change, restore, expectedStatus) {
    let changed = false, reads = 0;
    const raceLoader = async (...args) => {
      const context = await loader(...args); reads++;
      if (!changed && args[2]) { changed = true; await change(); }
      return context;
    };
    const before = await Goal.countDocuments();
    try {
      await assert.rejects(buildService(raceLoader).create({ id: String(actor.user._id) }, data), { statusCode: expectedStatus });
      assert.equal(changed, true); assert.ok(reads >= 2, 'Actual write conflict must trigger a fresh transaction proof');
      assert.equal(await Goal.countDocuments(), before);
    } finally { await restore(); }
  }
  await t.test('real write conflict rejects concurrent Plan closure after eligibility was read', async () => {
    await raced(hr, body, () => GoalPlan.updateOne({ _id: plan._id }, { status: 'closed' }),
      () => GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }), 409);
  });
  await t.test('real write conflict rejects concurrent parent cancellation', async () => {
    const { standaloneReason, ...base } = body;
    await raced(hr, { ...base, parentId: teamGoal.id }, () => Goal.updateOne({ _id: teamGoal.id }, { status: 'cancelled' }),
      () => Goal.updateOne({ _id: teamGoal.id }, { status: 'draft' }), 409);
  });
  await t.test('real conflicts reject owner disablement, membership moves and reporting revocation', async () => {
    await raced(hr, body, () => User.updateOne({ _id: owner.user._id }, { status: 'disabled' }),
      () => User.updateOne({ _id: owner.user._id }, { status: 'active' }), 403);
    await raced(hr, body, () => Employee.updateOne({ _id: owner.employee._id }, { departmentId: otherDep._id }),
      () => Employee.updateOne({ _id: owner.employee._id }, { departmentId: dep._id }), 403);
    // Remove unit leadership as an alternate grant, leaving only the direct report.
    await Team.updateOne({ _id: team._id }, { teamLeadEmployeeId: null });
    try {
      await raced(lead, body, () => Employee.updateOne({ _id: owner.employee._id }, { managerId: null }),
        () => Employee.updateOne({ _id: owner.employee._id }, { managerId: lead.employee._id }), 403);
    } finally { await Team.updateOne({ _id: team._id }, { teamLeadEmployeeId: lead.employee._id }); }
  });
  await t.test('real conflicts reject department headship revocation and ancestor corruption', async () => {
    const { standaloneReason, ...base } = body;
    await raced(manager, { ...base, scope: 'department', departmentId: String(dep._id), parentId: organizationGoal.id },
      () => Department.updateOne({ _id: dep._id }, { headEmployeeId: null }),
      () => Department.updateOne({ _id: dep._id }, { headEmployeeId: manager.employee._id }), 403);
    await raced(hr, { ...base, parentId: teamGoal.id },
      () => Goal.collection.updateOne({ _id: new mongoose.Types.ObjectId(departmentGoal.id) }, { $set: { parentGoalId: new mongoose.Types.ObjectId() } }),
      () => Goal.collection.updateOne({ _id: new mongoose.Types.ObjectId(departmentGoal.id) }, { $set: { parentGoalId: new mongoose.Types.ObjectId(organizationGoal.id) } }), 403);
  });
  await t.test('an external closure waits while guarded creation commits first', async () => {
    let external, completed = false;
    const insertModel = { create: async (...args) => {
      external = GoalPlan.updateOne({ _id: plan._id }, { status: 'closed' }).exec().then(() => { completed = true; });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(completed, false, 'External lifecycle change must wait for the guarded Plan write');
      return Goal.create(...args);
    } };
    try {
      const row = await buildService(loader, insertModel).create({ id: String(hr.user._id) }, body);
      rememberGoal(row.id); await external;
      assert.equal((await Goal.findById(row.id)).status, 'draft');
      assert.equal((await GoalPlan.findById(plan._id)).status, 'closed');
    } finally { if (external) await external; await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }); }
  });
  await t.test('insert failure rolls back the actual Goal and every internal guard revision', async () => {
    const before = new Map();
    for (const Model of Object.values(models)) before.set(Model, await Model.collection.find().sort({ _id: 1 }).toArray());
    const insertModel = { create: async (...args) => { await Goal.create(...args); throw new Error('Forced failure after actual insert'); } };
    await assert.rejects(buildService(loader, insertModel).create({ id: String(hr.user._id) }, body), /Forced failure/);
    for (const [Model, rows] of before) assert.deepEqual(await Model.collection.find().sort({ _id: 1 }).toArray(), rows);
  });
  await t.test('authorized details remain available; Stage 09 activation validates versions and legacy approval aliases stay absent', async () => {
    assert.equal((await request(owner, `/objectives/${proposal.id}`)).status, 200);
    for (const [path, method] of [[`/objectives/${proposal.id}`, 'PATCH'],
      [`/objectives/${proposal.id}/approve`, 'POST']]) {
      assert.equal((await request(hr, path, {}, method)).status, 404);
    }
    assert.equal((await request(owner, `/objectives/${proposal.id}/activate`, {})).status, 400);
    assert.equal((await request(owner, `/objectives/${proposal.id}/key-results`, {})).status, 400);
    for (const collection of ['keyResults', 'goalCheckIns']) assert.equal(await mongoose.connection.db.collection(collection).countDocuments(), 0);
  });
});
