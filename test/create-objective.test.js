require('node:test').beforeEach(t => require('./fixtures/history-test-context').mockHistory(t));
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { parseCreate, parseQuery } = require('../src/modules/goals/services/create-objective.validation');
const { creationOptions, authorizeSelection, creationCapabilities } = require('../src/modules/goals/services/create-objective.policy');
const { createObjectiveService } = require('../src/modules/goals/services/create-objective.service');
const { createObjectiveRepository, mapDraftToSchema } = require('../src/modules/goals/services/create-objective.repository');
const { createAuthorizedWrite } = require('../src/modules/goals/services/create-objective.guard');
const { createObjectiveController } = require('../src/modules/goals/controllers/create-objective.controller');
const { registerCreateObjective } = require('../src/modules/goals/routes/create-objective.routes');
const Goal = require('../src/modules/goals/models/goal');
const id = (n) => n.toString(16).padStart(24, '0');
const org = id(1), plan = id(2), dep = id(3), team = id(4), otherDep = id(5), otherTeam = id(6);
const hr = id(10), manager = id(11), lead = id(12), owner = id(13), outsider = id(14);
const orgGoal = id(30), depGoal = id(31), teamGoal = id(32);
function snapshot(actor = hr) {
  const Employee = [hr, manager, lead, owner, outsider].map((key) => ({ _id: key, organizationId: org,
    firstName: `Employee${key.slice(-2)}`, lastName: 'Test', departmentId: key === outsider ? otherDep : dep,
    teamId: key === outsider ? otherTeam : team, ...(key === owner ? { managerId: lead } : {}) }));
  return { userId: id(Number.parseInt(actor, 16) + 100), organization: { _id: org, status: 'active' }, Employee,
    User: Employee.map((e) => ({ _id: id(Number.parseInt(e._id, 16) + 100), employee: e._id, status: 'active',
      role: e._id === hr ? 'hr' : e._id === manager ? 'department_manager' : e._id === lead ? 'tech_lead' : 'employee' })),
    Department: [{ _id: dep, organizationId: org, name: 'Engineering', status: 'active', headEmployeeId: manager },
      { _id: otherDep, organizationId: org, name: 'Other department', status: 'active' }],
    Team: [{ _id: team, organizationId: org, name: 'API', status: 'active', departmentId: dep, teamLeadEmployeeId: lead },
      { _id: otherTeam, organizationId: org, name: 'Other team', status: 'active', departmentId: otherDep }],
    GoalPlan: [{ _id: plan, organizationId: org, name: 'Delivery', status: 'active' }],
    Goal: [{ _id: orgGoal, organizationId: org, planId: plan, level: 'organization', ownerEmployeeId: hr, title: 'Company', status: 'active' },
      { _id: depGoal, organizationId: org, planId: plan, level: 'department', ownerEmployeeId: manager,
        departmentId: dep, parentGoalId: orgGoal, title: 'Engineering', status: 'active' },
      { _id: teamGoal, organizationId: org, planId: plan, level: 'team', ownerEmployeeId: lead,
        teamId: team, departmentId: dep, parentGoalId: depGoal, title: 'API team', status: 'active' }] };
}
const input = { mode: 'assign', planId: plan, scope: 'individual', ownerId: owner, title: ' Build API ', parentId: teamGoal };
function fixture(s = snapshot()) {
  const writes = [];
  const service = createObjectiveService({ repository: { loadContext: async () => s,
    withWriteContext: async (actor, q, work) => work(s, async (draft) => { writes.push(draft); return { id: id(99) }; }) } });
  return { service, writes, s };
}
const forbidden = (fn) => assert.rejects(fn, { statusCode: 403 });

for (const [scope, fields] of [['organization', { ownerId: hr }], ['department', { departmentId: dep, parentId: orgGoal }],
  ['team', { teamId: team, parentId: depGoal }], ['individual', { parentId: teamGoal }]]) {
  test(`authorized ${scope} creation forces draft state and trusted identities`, async () => {
    const f = fixture();
    const { parentId, ...base } = input;
    const row = await f.service.create({ id: f.s.userId, role: 'employee' }, { ...base, scope, ...fields });
    assert.equal(row.scope, scope);
    assert.equal(row.title, 'Build API');
    assert.equal(row.status, 'draft');
    assert.equal(row.approval, 'not_submitted');
    assert.equal(row.aggregationMode, 'own_key_results');
    assert.equal(row.reportedProgress, 0);
    assert.equal(row.verifiedProgress, null);
    assert.equal(row.version, 1);
    assert.equal(row.canViewDetails, true);
    assert.equal(f.writes[0].createdByUserId, f.s.userId);
    assert.equal(f.writes[0].createdByEmployeeId, hr);
    assert.equal(f.writes[0].organizationId, org);
  });
}
test('self-proposal resolves Employee independently of User ID and ignores token role', async () => {
  const f = fixture(snapshot(owner));
  const { ownerId, ...body } = input;
  const row = await f.service.create({ id: f.s.userId, role: 'admin' }, { ...body, mode: 'propose' });
  assert.equal(row.ownerId, owner);
  assert.notEqual(row.ownerId, f.s.userId);
  assert.equal(f.writes[0].creationMode, 'propose');
});
test('proposal rejects owner overrides including null, empty and undefined', () => {
  for (const ownerId of [owner, null, '', undefined]) assert.throws(() => parseCreate({ ...input, mode: 'propose', ownerId }), { statusCode: 400 });
  const { ownerId, ...body } = input;
  assert.throws(() => parseCreate({ ...body, mode: 'propose', scope: 'team', teamId: team }), { statusCode: 400 });
});
test('strict allowlist rejects all identity, lifecycle, progress and version overrides', () => {
  for (const key of ['organizationId', 'createdBy', 'createdByUserId', 'createdByEmployeeId', 'employeeId', 'role',
    'status', 'approval', 'aggregationMode', 'reportedProgress', 'verifiedProgress', 'progress', 'version', '__v', 'writeVersion',
    '_id', 'id', 'parentIds', 'ownerEmployeeId', 'level', '__proto__']) {
    assert.throws(() => parseCreate({ ...input, [key]: 'spoof' }), { statusCode: 400 }, key);
  }
});
test('input validates lengths, units, enums, IDs and exactly one parent or standalone reason', () => {
  for (const patch of [{ title: ' ' }, { title: 'x'.repeat(161) }, { title: [] }, { description: null },
    { description: 'x'.repeat(2001) }, { scope: 'toString' }, { mode: 'bad' }, { planId: 'bad' }, { ownerId: [] },
    { departmentId: dep }, { teamId: team }, { parentId: [teamGoal] }, { standaloneReason: 'both' },
    { parentId: undefined }, { parentId: undefined, standaloneReason: ' ' }, { parentId: undefined, standaloneReason: 'x'.repeat(1001) }]) {
    assert.throws(() => parseCreate({ ...input, ...patch }), { statusCode: 400 });
  }
  for (const raw of [null, [], 12, {}]) assert.throws(() => parseCreate(raw), { statusCode: 400 });
  assert.equal(parseCreate({ ...input, planId: plan.toUpperCase() }).planId, plan);
  assert.throws(() => parseCreate({ ...input, scope: 'department' }), { statusCode: 400 });
  assert.throws(() => parseCreate({ ...input, scope: 'team' }), { statusCode: 400 });
  assert.throws(() => parseCreate({ ...input, scope: 'organization' }), { statusCode: 400 });
});
test('standalone justification is trimmed and retained without parent', async () => {
  const { parentId, ...body } = input;
  const row = await fixture().service.create({}, { ...body, standaloneReason: ' No relevant parent ' });
  assert.equal(row.parentId, null);
  assert.equal(row.standaloneReason, 'No relevant parent');
});
for (const parentId of [orgGoal, depGoal]) test(`individual can skip hierarchy below ${parentId}`, async () => {
  await fixture().service.create({}, { ...input, parentId });
});
test('assignment requires actual headship, leadership or direct reports', async () => {
  for (const actor of [owner, outsider]) await forbidden(fixture(snapshot(actor)).service.create({}, input));
  await fixture(snapshot(manager)).service.create({}, input);
  await fixture(snapshot(lead)).service.create({}, input);
  const f = fixture(snapshot(outsider));
  f.s.User.find((u) => String(u.employee) === outsider).role = 'department_manager';
  await forbidden(f.service.create({}, input));
  await forbidden(fixture(snapshot(lead)).service.create({}, { ...input, ownerId: outsider, parentId: orgGoal }));
});
for (const scope of ['department', 'team']) test(`${scope} owner must actually belong to or lead the selected unit`, async () => {
  const body = { ...input, scope, ownerId: outsider, parentId: orgGoal,
    ...(scope === 'department' ? { departmentId: dep } : { teamId: team }) };
  await forbidden(fixture().service.create({}, body));
});
for (const status of ['invited', 'disabled', 'otp_verified']) test(`owner account ${status} is ineligible`, async () => {
  const f = fixture(); f.s.User.find((u) => u.employee === owner).status = status;
  await forbidden(f.service.create({}, input)); assert.equal(f.writes.length, 0);
});
test('missing, inconsistent and foreign Employee mapping fails closed', async () => {
  for (const patch of [{ organizationId: null }, { organizationId: id(999) }, { user: id(999) }]) {
    const f = fixture(); Object.assign(f.s.Employee.find((e) => e._id === owner), patch);
    await forbidden(f.service.create({}, input));
  }
  const f = fixture(); f.s.Employee = f.s.Employee.filter((e) => e._id !== hr);
  await forbidden(f.service.create({}, input));
});
for (const status of ['closed', 'archived']) test(`${status} Plan returns conflict without writing`, async () => {
  const f = fixture(); f.s.GoalPlan[0].status = status;
  await assert.rejects(f.service.create({}, input), { statusCode: 409 }); assert.equal(f.writes.length, 0);
});
for (const status of ['completed', 'cancelled']) test(`${status} parent returns conflict`, async () => {
  const f = fixture(); f.s.Goal.find((g) => g._id === teamGoal).status = status;
  await assert.rejects(f.service.create({}, input), { statusCode: 409 });
});
for (const [label, mutate] of [
  ['cross Plan', (s) => { s.Goal[2].planId = id(999); }],
  ['cross organization', (s) => { s.Goal[2].organizationId = id(999); }],
  ['same scope', (s) => { s.Goal[2].level = 'individual'; }],
  ['wrong team', (s) => { s.Employee.find((e) => e._id === owner).teamId = otherTeam; s.Employee.find((e) => e._id === owner).departmentId = otherDep; }],
  ['wrong department ancestor', (s) => { s.Goal[1].departmentId = otherDep; s.Goal[1].ownerEmployeeId = outsider; }],
  ['cycle', (s) => { s.Goal[0].parentGoalId = teamGoal; }],
  ['missing ancestor', (s) => { s.Goal[1].parentGoalId = id(999); }],
  ['legacy lower root without justification', (s) => { s.Goal[2].parentGoalId = null; }],
  ['inactive unit', (s) => { s.Team[0].status = 'inactive'; }],
  ['inconsistent membership', (s) => { s.Employee.find((e) => e._id === owner).departmentId = otherDep; }],
]) test(`${label} parent/chain rejected`, async () => {
  const f = fixture(); mutate(f.s); await forbidden(f.service.create({}, input)); assert.equal(f.writes.length, 0);
});
test('options filter scope, unit, owner and private/unrelated parents', () => {
  const s = snapshot(owner), q = parseQuery({ mode: 'propose', planId: plan, scope: 'individual' });
  s.Goal.push({ ...s.Goal[1], _id: id(98), title: 'SECRET unrelated department', departmentId: otherDep, ownerEmployeeId: outsider });
  const options = creationOptions(s, q);
  assert.deepEqual(options.scopes.map((row) => row.id), ['individual']);
  assert.deepEqual(options.owners.map((row) => row.id), [owner]);
  assert.deepEqual(options.parents.map((row) => row.id), [orgGoal, depGoal, teamGoal]);
  assert.equal(JSON.stringify(options).includes('SECRET'), false);
  assert.deepEqual(Object.keys(options.self).sort(), ['id', 'label']);
  assert.deepEqual(creationOptions(s, { ...q, planId: id(999) }).scopes, []);
  assert.deepEqual(creationOptions(s, { ...q, planId: '' }).parents, []);
});
test('options reject unknown, repeated and object-shaped selections', () => {
  for (const patch of [{ mode: ['assign'] }, { scope: ['individual'] }, { ownerId: {} }, { role: 'admin' },
    { scope: 'toString' }, { planId: null }]) assert.throws(() => parseQuery({ mode: 'assign', ...patch }), { statusCode: 400 });
});
test('missing authenticated actor and company context are rejected', async () => {
  const f = fixture(); await assert.rejects(f.service.create(null, input), { statusCode: 401 });
  await assert.rejects(f.service.options(null, { mode: 'assign' }), { statusCode: 401 });
  f.s.organization = null; await assert.rejects(f.service.create({}, input), { statusCode: 409 });
});
test('mapper excludes arbitrary fields and legacy hydration does not invent Stage 05 state', () => {
  const mapped = mapDraftToSchema({ ...input, organizationId: org, createdByUserId: id(110),
    createdByEmployeeId: hr, creationMode: 'assign', status: 'active', secret: 'private' });
  assert.equal(mapped.level, 'individual'); assert.equal(mapped.ownerEmployeeId, owner);
  assert.equal(mapped.status, 'draft'); assert.equal(mapped.checkInRevision, 0); assert.equal(mapped.secret, undefined);
  const legacy = Goal.hydrate({ _id: id(99), organizationId: org, planId: plan, level: 'individual', ownerEmployeeId: owner, createdBy: id(110), title: 'Legacy' });
  for (const key of ['approval', 'version', 'aggregationMode', 'reportedProgress', 'verifiedProgress', 'creationMode']) assert.equal(legacy[key], undefined);
});
test('repository requires the guard and passes the transaction session to the existing Goal model', async () => {
  assert.throws(() => createObjectiveRepository({ guardedWrite: null }));
  const session = {}, s = snapshot(); let inserts = 0;
  const repository = createObjectiveRepository({ loadContext: async () => s, guardedWrite: (actor, q, work) => work(s, session),
    Goal: { create: async (docs, options) => { inserts++; assert.equal(options.session, session); assert.equal(docs[0].status, 'draft'); return [{ _id: id(99) }]; } } });
  await createObjectiveService({ repository }).create({}, input); assert.equal(inserts, 1);
  const unsafe = createObjectiveRepository({ guardedWrite: (actor, q, work) => work(s, null) });
  await assert.rejects(createObjectiveService({ repository: unsafe }).create({}, input), /session/);
});
test('guard modifies every proof dependency and reloads eligibility in the same transaction', async () => {
  const s = snapshot(), q = parseCreate(input), session = {}, locks = [];
  const proof = authorizeSelection(s, q); let loads = 0;
  const models = Object.fromEntries(['Organization', 'GoalPlan', 'User', 'Employee', 'Department', 'Team', 'Goal'].map((model) => [model, {
    findOneAndUpdate(filter, update, options) {
      assert.equal(options.session, session); assert.equal(options.timestamps, false);
      assert.deepEqual(update, { $inc: { [model === 'GoalPlan' ? 'writeVersion' : '__v']: 1 } });
      locks.push(`${model}:${filter._id}`); return { select() { return this; }, lean: async () => ({ _id: filter._id }) };
    },
  }]));
  const guard = createAuthorizedWrite({ models, loadAuthorizedContext: async (actor, query, passedSession) => {
    loads++; assert.equal(passedSession, session); return s;
  }, connection: { transaction: async (work) => work(session) } });
  await guard({}, q, async (context, passedSession) => { assert.equal(context, s); assert.equal(passedSession, session); });
  assert.equal(loads, 2);
  assert.deepEqual(new Set(locks), new Set(proof.dependencies.map((dep) => `${dep.model}:${dep.id}`)));
  assert.ok(locks.includes(`User:${id(113)}`));
  assert.ok(locks.includes(`Goal:${orgGoal}`));
});
test('guard refuses unavailable transaction support', async () => {
  const guard = createAuthorizedWrite({ models: {}, loadAuthorizedContext: async () => snapshot(),
    connection: { transaction: async () => { const error = new Error('Transaction numbers are only allowed on a replica set'); error.code = 20; throw error; } } });
  await assert.rejects(guard({}, parseCreate(input), assert.fail), { statusCode: 503 });
});
test('capabilities fail closed and role-only management grants no assignment', () => {
  assert.deepEqual(creationCapabilities({}), { assign: false, propose: false });
  const actor = { user: { status: 'active', employee: owner, role: 'department_manager' },
    employee: { _id: owner, organizationId: org }, organizationId: org, organizationStatus: 'active' };
  assert.deepEqual(creationCapabilities(actor), { assign: false, propose: true });
});
test('controller preserves envelope/errors and routes require authentication', async () => {
  const f = fixture(); const controller = createObjectiveController({ service: f.service, resolveActor: async () => ({ id: f.s.userId }) });
  const response = { set(key, value) { assert.equal(value, 'private, no-store'); }, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await controller.create({ body: input }, response, assert.fail);
  assert.equal(response.code, 201); assert.equal(response.body.success, true);
  let error; await controller.create({ body: { ...input, version: 2 } }, response, (value) => { error = value; });
  assert.equal(error.statusCode, 400);
  const calls = [], auth = () => {};
  registerCreateObjective({ get(...args) { calls.push(args); }, post(...args) { calls.push(args); } }, auth, controller);
  assert.deepEqual(calls.map((row) => row[0]), ['/objectives/creation-options', '/objectives']);
  assert.ok(calls.every((row) => row[1] === auth));
});

test('new draft persistence explicitly initializes completion workflow metadata',()=>{const {mapDraftToSchema}=require('../src/modules/goals/services/create-objective.repository');const raw=mapDraftToSchema({});assert.equal(raw.completionRevision,0);assert.equal(raw.currentCompletionRequestId,null);assert.equal(raw.confirmedCompletionId,null);assert.equal(raw.completedAt,null);});
