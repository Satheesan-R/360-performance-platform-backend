// Adapted Stage 03 reference tests against the existing Plan service/repository/controller.
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateCreate, isDateOnly } = require('../src/modules/goals/services/create-plan.validation');
const { createPlansService } = require('../src/modules/goals/services/plans.service');
const { createPlansRepository } = require('../src/modules/goals/services/plans.repository');
const { createPlansController } = require('../src/modules/goals/controllers/plans.controller');
const { registerPlanCreate } = require('../src/modules/goals/routes/plans.routes');
const { canCreatePlan } = require('../src/modules/goals/services/readaccess');
const id = (n) => n.toString(16).padStart(24, '0');
const actor = { user: { _id: id(1), employee: id(2), role: 'hr', status: 'active' },
  employee: { _id: id(2), organizationId: id(3) }, organizationId: id(3), admin: true };
const good = { title: ' Delivery ', startDate: '2027-01-01', endDate: '2027-06-30' };
const row = (input = validateCreate(good)) => ({ id: id(4), ...input, status: 'draft', visibleObjectives: 0,
  canViewDetails: true, version: 1 });
const invalid = (input) => assert.throws(() => validateCreate(input), { statusCode: 400 });
const service = (insertDraft, canCreate = canCreatePlan) => createPlansService({ insertDraft, canCreate });

test('defaults independent approval and zero grace only for new input', () => {
  assert.deepEqual(validateCreate(good), { title: 'Delivery', description: '', startDate: good.startDate,
    endDate: good.endDate, approvalRequired: true, graceDays: 0 });
});
test('reject blank, overlong and non-string names/descriptions; trim text', () => {
  for (const title of [' ', 'x'.repeat(121), null, 12, [], {}]) invalid({ ...good, title });
  for (const description of ['x'.repeat(2001), null, 12, [], {}]) invalid({ ...good, description });
  assert.equal(validateCreate({ ...good, description: ' Text ' }).description, 'Text');
  assert.equal(validateCreate({ ...good, title: 'x'.repeat(120), description: 'x'.repeat(2000) }).title.length, 120);
});
test('reject impossible/reversed dates, year zero, timestamps and wrong types', () => {
  for (const startDate of ['2027-02-29', '2027-04-31', '2027-07-01', '0000-01-01', '2027-1-01',
    '2027-01-01T00:00:00Z', null, 2027]) invalid({ ...good, startDate });
  assert.equal(isDateOnly('2028-02-29'), true);
  assert.equal(isDateOnly('0001-01-01'), true);
  assert.equal(isDateOnly('9999-12-31'), true);
});
test('same day and complete supported date range are permitted', () => {
  assert.equal(validateCreate({ ...good, endDate: good.startDate }).endDate, good.startDate);
  assert.equal(validateCreate({ ...good, startDate: '0001-01-01', endDate: '9999-12-31' }).startDate, '0001-01-01');
});
test('grace must be a bounded non-negative integer', () => {
  for (const graceDays of [-1, 1.5, 366, '5', null, Infinity, NaN, true]) invalid({ ...good, graceDays });
  assert.equal(validateCreate({ ...good, graceDays: 365 }).graceDays, 365);
});
test('approval bypass or wrong type rejected', () => {
  for (const approvalRequired of [false, null, 'true', 1, {}]) invalid({ ...good, approvalRequired });
});
test('reject mass assignment and non-object bodies', () => {
  for (const key of ['name', 'status', 'organizationId', 'ownerId', 'createdBy', 'employeeId', 'role',
    'version', '__v', 'writeVersion', 'progress', 'id', '_id', 'access', '__proto__']) {
    invalid({ ...good, [key]: 'attacker' });
  }
  for (const body of [null, undefined, [], '', 1, {}]) invalid(body);
});
test('service passes only normalized input and the server actor to persistence', async () => {
  let writes = 0;
  const s = service(async (context, input) => {
    writes++;
    assert.equal(context, actor);
    assert.deepEqual(input, validateCreate(good));
    return row(input);
  });
  assert.equal((await s.create(actor, good)).status, 'draft');
  assert.equal(writes, 1);
});
test('unauthenticated and denied callers never write', async () => {
  const s = service(() => assert.fail('must not write'), () => false);
  await assert.rejects(s.create(null, good), { statusCode: 401 });
  await assert.rejects(s.create(actor, good), { statusCode: 403 });
});
test('capability requires verified user, linked employee, company scope and HR/admin permission', async () => {
  for (const denied of [{}, { ...actor, organizationId: null }, { ...actor, employee: null },
    { ...actor, employee: { ...actor.employee, organizationId: null } },
    { ...actor, user: { ...actor.user, employee: id(99) } },
    { ...actor, user: { ...actor.user, _id: null } },
    { ...actor, user: { ...actor.user, status: 'disabled' } },
    ...['employee', 'tech_lead', 'department_manager'].map((role) => ({ ...actor, user: { ...actor.user, role } }))]) {
    assert.equal(canCreatePlan(denied), false);
    await assert.rejects(service(() => assert.fail('must not write')).create(denied, good), { statusCode: 403 });
  }
  assert.equal(canCreatePlan(actor), true);
});
test('invalid request never reaches persistence', async () => {
  await assert.rejects(service(() => assert.fail('must not write')).create(actor, { ...good, status: 'active' }), { statusCode: 400 });
});
test('service permits overlapping periods and duplicate titles', async () => {
  let writes = 0;
  const s = service(async () => { writes++; return row(); });
  await s.create(actor, good);
  await s.create(actor, good);
  assert.equal(writes, 2);
});
test('repository maps to real fields, forces draft/version and returns a safe PlanDetail', async () => {
  const repository = createPlansRepository({ GoalPlan: { async create(doc) {
    assert.deepEqual(doc, { name: 'Delivery', description: '', startDate: new Date('2027-01-01T00:00:00.000Z'),
      endDate: new Date('2027-06-30T00:00:00.000Z'), approvalRequired: true, graceDays: 0,
      version: 1, status: 'draft', organizationId: actor.organizationId, createdBy: actor.user._id });
    return { ...doc, _id: id(4), __v: 0, writeVersion: 0 };
  } } });
  assert.deepEqual(await repository.insertDraft(actor, validateCreate(good)), row());
  await assert.rejects(repository.insertDraft({ ...actor, admin: false }, validateCreate(good)), { statusCode: 403 });
});
test('controller returns HTTP 201 with existing envelope and private caching', async () => {
  const controller = createPlansController({ resolveActor: async () => actor, service: service(async () => row()) });
  const response = { set(key, value) { assert.equal(value, 'private, no-store'); },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await controller.create({ body: good }, response, assert.fail);
  assert.equal(response.code, 201);
  assert.deepEqual(response.body, { success: true, data: row() });
});
test('controller forwards safe validation errors into existing middleware', async () => {
  const controller = createPlansController({ resolveActor: async () => actor, service: service(assert.fail) });
  let error;
  await controller.create({ body: {} }, { set() {} }, (value) => { error = value; });
  assert.equal(error.statusCode, 400);
});
test('create route requires authentication', () => {
  const authenticate = () => {}, controller = () => {};
  const router = { post(...args) { assert.deepEqual(args, ['/plans', authenticate, controller]); } };
  registerPlanCreate(router, authenticate, controller);
  assert.throws(() => registerPlanCreate(router, null, controller));
});
