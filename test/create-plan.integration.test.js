const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'create-plan-integration-secret';
const app = require('../src/app');
const Organization = require('../src/modules/organization/models/organization');
const Employee = require('../src/modules/auth/models/employee');
const User = require('../src/modules/auth/models/usermodel');
const GoalPlan = require('../src/modules/goals/models/goalplan');

const uri = process.env.GOALS_CREATE_PLAN_TEST_URI;
test('draft Plan creation with actual JWT, HTTP and MongoDB', {
  skip: !uri && 'Set GOALS_CREATE_PLAN_TEST_URI to an empty dedicated *_test database',
}, async (t) => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const other of [process.env.GOALS_PLANS_TEST_URI, process.env.GOALS_OVERVIEW_TEST_URI]) {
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
    const doc = await Model.create(data);
    if (!created.has(Model)) created.set(Model, []);
    created.get(Model).push(doc._id);
    return doc;
  }
  const org = await insert(Organization, { name: 'Create Plan test', code: 'CREATE' });
  let sequence = 0;
  const token = (user, extra = {}) => jwt.sign({ id: String(user._id), role: 'admin', ...extra }, process.env.JWT_SECRET);
  async function person(role, organizationId = org._id, status = 'active') {
    const number = ++sequence;
    const employee = await insert(Employee, { organizationId, employeeNumber: `CP-${number}`,
      firstName: `Creator${number}`, lastName: 'Test', workEmail: `create${number}@example.test` });
    const user = await insert(User, { employee: employee._id, email: employee.workEmail, role, status });
    return { employee, user, token: token(user) };
  }
  const hr = await person('hr');
  const admin = await person('admin');
  const employee = await person('employee');
  const lead = await person('tech_lead');
  const manager = await person('department_manager');
  const nullOrgAdmin = await person('admin', null);
  const foreignAdmin = await person('admin', new mongoose.Types.ObjectId());
  const disabled = await person('hr', org._id, 'disabled');
  const unlinked = await insert(User, { email: 'unlinked-create@example.test', role: 'admin', status: 'active' });
  const legacy = await insert(GoalPlan, { name: 'L'.repeat(180), organizationId: org._id, createdBy: hr.user._id,
    startDate: new Date('2027-01-01'), endDate: new Date('2027-06-30') });
  const legacyBefore = await GoalPlan.collection.findOne({ _id: legacy._id });
  const body = { title: ' Banking ', description: ' Delivery ', startDate: '2027-01-01',
    endDate: '2027-06-30', approvalRequired: true, graceDays: 5 };
  server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor, data = body, path = '/plans', method = 'POST') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/goals${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}) },
      ...(method === 'GET' ? {} : { body: JSON.stringify(data) }),
    });
    const result = await response.json();
    if (response.status === 201 && result.data?.id) created.get(GoalPlan).push(new mongoose.Types.ObjectId(result.data.id));
    return { response, body: result };
  }
  async function rejected(actor, data, status, path) {
    const before = await GoalPlan.countDocuments();
    const result = await request(actor, data, path);
    assert.equal(result.response.status, status);
    assert.equal(result.body.success === true, false);
    assert.equal('stack' in result.body, false);
    assert.equal(await GoalPlan.countDocuments(), before, 'Denied/invalid requests must not write');
    return result;
  }
  let receipt;
  await t.test('unauthenticated, forged roles, unauthorized management and unsafe scope cannot write', async () => {
    await rejected(null, body, 401);
    await rejected({ token: 'invalid' }, body, 401);
    for (const actor of [employee, lead, manager, nullOrgAdmin, foreignAdmin, { token: token(unlinked) }]) {
      await rejected(actor, body, 403);
    }
    await rejected(disabled, body, 401);
    await rejected({ token: token(hr.user, { purpose: 'activation' }) }, body, 401);
    await rejected(employee, body, 403, `/plans?role=hr&employeeId=${hr.employee._id}&organizationId=${org._id}`);
    // A role change in MongoDB revokes permission even while the JWT still says admin.
    await User.updateOne({ _id: hr.user._id }, { role: 'employee' });
    await rejected(hr, body, 403);
    await User.updateOne({ _id: hr.user._id }, { role: 'hr' });
  });
  await t.test('authorized HR persists a trimmed draft with server identity and version', async () => {
    const result = await request(hr);
    assert.equal(result.response.status, 201);
    assert.equal(result.response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Object.keys(result.body).sort(), ['data', 'success']);
    receipt = result.body.data;
    assert.deepEqual(receipt, { id: receipt.id, title: 'Banking', description: 'Delivery',
      startDate: body.startDate, endDate: body.endDate, status: 'draft', visibleObjectives: 0,
      canViewDetails: true, approvalRequired: true, graceDays: 5, version: 1 });
    const stored = await GoalPlan.collection.findOne({ _id: new mongoose.Types.ObjectId(receipt.id) });
    assert.equal(stored.name, 'Banking');
    assert.equal(stored.status, 'draft');
    assert.equal(stored.version, 1);
    assert.equal(stored.approvalRequired, true);
    assert.equal(stored.graceDays, 5);
    assert.equal(String(stored.createdBy), String(hr.user._id));
    assert.equal(String(stored.organizationId), String(org._id));
    assert.equal(stored.startDate.toISOString(), '2027-01-01T00:00:00.000Z');
    assert.equal('title' in stored, false);
  });
  await t.test('invalid names, text types, calendar dates and ordering do not write', async () => {
    for (const invalid of [null, [], {}, { ...body, title: '' }, { ...body, title: ' ' },
      { ...body, title: 1 }, { ...body, title: 'x'.repeat(121) }, { ...body, description: null },
      { ...body, description: 'x'.repeat(2001) }, { ...body, startDate: '2027-02-29' },
      { ...body, startDate: '2027-04-31' }, { ...body, startDate: '0000-01-01' },
      { ...body, startDate: '2027-1-01' }, { ...body, startDate: '2027-01-01T00:00:00Z' },
      { ...body, endDate: '2026-12-31' }, { ...body, endDate: '2027-02-30' }]) await rejected(hr, invalid, 400);
  });
  await t.test('grace bounds, approval bypass and client-controlled fields do not write', async () => {
    for (const graceDays of [-1, 1.5, 366, '5', null, true]) await rejected(hr, { ...body, graceDays }, 400);
    for (const approvalRequired of [false, 'true', 1, null]) await rejected(hr, { ...body, approvalRequired }, 400);
    for (const key of ['name', 'status', 'organizationId', 'createdBy', 'createdByUserId', 'employeeId',
      'role', 'ownerId', 'version', '__v', 'writeVersion', 'progress', 'id', '_id', 'access']) {
      await rejected(hr, { ...body, [key]: 'attacker' }, 400);
    }
  });
  await t.test('admin permission comes from the database; equal/overlapping periods and duplicate titles work', async () => {
    const actor = { ...admin, token: token(admin.user, { role: 'employee' }) };
    const sameDay = await request(actor, { title: 'Banking', startDate: body.startDate, endDate: body.startDate });
    assert.equal(sameDay.response.status, 201);
    assert.equal(sameDay.body.data.graceDays, 0);
    assert.equal(sameDay.body.data.approvalRequired, true);
    assert.equal(sameDay.body.data.status, 'draft');
    const duplicate = await request(hr);
    assert.equal(duplicate.response.status, 201);
    assert.notEqual(duplicate.body.data.id, receipt.id, 'Idempotency is not promised');
    const bounds = await request(hr, { title: 'x'.repeat(120), description: 'x'.repeat(2000),
      startDate: '0001-01-01', endDate: '9999-12-31', graceDays: 365 });
    assert.equal(bounds.response.status, 201);
    assert.equal(bounds.body.data.startDate, '0001-01-01');
    assert.equal(bounds.body.data.endDate, '9999-12-31');
    const leap = await request(hr, { title: 'Leap day', startDate: '2028-02-29', endDate: '2028-02-29' });
    assert.equal(leap.response.status, 201);
  });
  await t.test('created Plan is visible through Stage 02 list/detail and overview', async () => {
    const detail = await request(hr, undefined, `/plans/${receipt.id}`, 'GET');
    assert.equal(detail.response.status, 200);
    assert.deepEqual(detail.body.data, receipt);
    const data = (await request(hr, undefined, '/plans?search=banking&status=draft', 'GET')).body.data;
    assert.ok(data.plans.some((plan) => plan.id === receipt.id && plan.visibleObjectives === 0));
    assert.equal(data.access.createPlan, true);
    assert.equal(data.summary.total, await GoalPlan.countDocuments({ organizationId: org._id }));
    const overview = (await request(hr, undefined, '/overview', 'GET')).body.data;
    assert.equal(overview.access.createPlan, true);
    assert.ok(overview.plans.some((plan) => plan.id === receipt.id && plan.status === 'draft'));
    assert.equal(overview.summary.visibleObjectives, 0);
    assert.equal((await request(employee, undefined, '/plans', 'GET')).body.data.access.createPlan, false);
    assert.equal((await request(foreignAdmin, undefined, `/plans/${receipt.id}`, 'GET')).response.status, 403);
  });
  await t.test('legacy policies stay absent in storage, hydration and detail', async () => {
    const detail = (await request(hr, undefined, `/plans/${legacy._id}`, 'GET')).body.data;
    for (const key of ['approvalRequired', 'graceDays', 'version']) {
      assert.equal(detail[key], null);
      assert.equal(Object.hasOwn((await GoalPlan.findById(legacy._id)).toObject(), key), false);
    }
    assert.deepEqual(await GoalPlan.collection.findOne({ _id: legacy._id }), legacyBefore);
    // Existing names above the new API limit remain valid in the retained model.
    await (await GoalPlan.findById(legacy._id)).validate();
  });
  await t.test('creation has no associated business writes and no other lifecycle operation is mounted', async () => {
    for (const collection of ['goals', 'keyResults', 'goalCheckIns', 'reviewCycles']) {
      assert.equal(await mongoose.connection.db.collection(collection).countDocuments(), 0);
    }
    for (const [path, method] of [[`/plans/${receipt.id}`, 'PATCH'], [`/plans/${receipt.id}/activate`, 'POST'],
      [`/plans/${receipt.id}/close`, 'POST'], [`/plans/${receipt.id}/archive`, 'POST']]) {
      assert.equal((await request(hr, body, path, method)).response.status, 404);
    }
    assert.equal((await GoalPlan.findById(receipt.id)).status, 'draft');
  });
  await t.test('missing singleton organization fails before persistence', async () => {
    await Organization.deleteOne({ _id: org._id });
    await rejected(hr, body, 409);
  });
});
