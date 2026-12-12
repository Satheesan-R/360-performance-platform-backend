'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const mongoose = require('mongoose'), jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage10-isolated-integration-secret';
const app = require('../src/app');
const records = require('../src/modules/goals/models/approval-records');
const { createCheckInRepository, createTrustedLoaders, storageReady } = require('../src/modules/goals/services/check-in.repository');
const { createCheckInService } = require('../src/modules/goals/services/check-in.service');
const { createAuthorizedWrite } = require('../src/modules/goals/services/create-objective.guard');
const { createDetailLoader, createKeyResultsRepository } = require('../src/modules/goals/services/key-results.repository');
const { createKeyResultsService } = require('../src/modules/goals/services/key-results.service');
const { authorizeDetailWrite } = require('../src/modules/goals/services/key-results.policy');
const { authorize } = require('../src/modules/goals/services/check-in.policy');
const { businessDate } = require('../src/modules/goals/services/check-in.validation');
const { runMigration } = require('../scripts/migrate-goal-check-ins');
const legacy = require('../src/modules/goals/services/goalservice');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'), Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'), Team: require('../src/modules/organization/models/team'),
  GoalPlan: require('../src/modules/goals/models/goalplan'), Goal: require('../src/modules/goals/models/goal'),
  KeyResult: require('../src/modules/goals/models/keyresult'), GoalCheckIn: require('../src/modules/goals/models/goalcheckin'),
};
const { Organization, User, Employee, Department, Team, GoalPlan, Goal, KeyResult, GoalCheckIn } = models;
const uri = process.env.GOALS_CHECK_INS_TEST_URI;
test('Stage 10 real HTTP/JWT/MongoDB authorization, measurements, migration, rollback and concurrency', {
  skip: !uri && 'Set GOALS_CHECK_INS_TEST_URI to a distinct empty replica-set *_test database',
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const [key, value] of Object.entries(process.env)) if (/^GOALS_.*_TEST_URI$/.test(key) && key !== 'GOALS_CHECK_INS_TEST_URI') assert.notEqual(value, uri);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  await require('./fixtures/history-test-context').install(t);
  const topology = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(topology.setName || topology.msg === 'isdbgrid', 'A real transaction deployment is required');
  let server, org, serial = 0;
  const created = new Map();
  const remember = (Model, id) => { if (!created.has(Model)) created.set(Model, new Set()); created.get(Model).add(String(id)); };
  t.after(async () => {
    try {
      if (server) await new Promise(resolve => server.close(resolve));
      if (org) for (const Model of [require('../src/modules/goals/models/verification-decision').VerificationDecision, GoalCheckIn, records.Activation, records.Decision, records.Submission]) await Model.collection.deleteMany({ organizationId: org._id });
      for (const [Model, ids] of [...created].reverse()) await Model.collection.deleteMany({ _id: { $in: [...ids].map(id => new mongoose.Types.ObjectId(id)) } });
    } finally { await mongoose.disconnect(); }
  });
  for (const { name } of await mongoose.connection.db.listCollections().toArray())
    assert.equal(await mongoose.connection.db.collection(name).countDocuments(), 0, 'Refusing nonempty integration database');
  for (const Model of Object.values(models)) { await Model.createCollection(); await Model.createIndexes(); }
  await records.provisionStorage(); await require('../src/modules/goals/models/verification-decision').provisionStorage(); assert.equal(await storageReady(), true);
  const insert = async (Model, data) => { const doc = await Model.create(data); remember(Model, doc._id); return doc; };
  org = await insert(Organization, { name: 'Stage10 isolated', code: 'S10', status: 'active', timezone: 'Asia/Colombo' });
  async function person(role = 'employee', extra = {}) {
    const employee = await insert(Employee, { organizationId: org._id, firstName: 'Person', lastName: String(++serial),
      employeeNumber: 'S10-' + serial, workEmail: 's10-' + serial + '@example.test', ...extra });
    const user = await insert(User, { employee: employee._id, email: employee.workEmail, role, status: 'active' });
    await Employee.updateOne({ _id: employee._id }, { user: user._id });
    return { employee, user, auth: { id: String(user._id) }, token: jwt.sign({ id: String(user._id), role }, process.env.JWT_SECRET) };
  }
  const hr = await person('hr'), manager = await person('department_manager');
  const dep = await insert(Department, { organizationId: org._id, name: 'Engineering', code: 'S10-D', headEmployeeId: manager.employee._id });
  await Employee.updateOne({ _id: manager.employee._id }, { departmentId: dep._id });
  const owner = await person('employee', { departmentId: dep._id, managerId: manager.employee._id });
  const peer = await person('employee', { departmentId: dep._id }), foreign = await person('hr', { organizationId: new mongoose.Types.ObjectId() });
  const nullOrg = await person('employee', { organizationId: null });
  const team = await insert(Team, { organizationId: org._id, name: 'Backend', code: 'S10-T', departmentId: dep._id, teamLeadEmployeeId: manager.employee._id });
  await Employee.updateOne({ _id: owner.employee._id }, { teamId: team._id });
  const plan = await insert(GoalPlan, { organizationId: org._id, name: 'Delivery', status: 'active',
    startDate: '2000-01-01', endDate: '2099-12-31', graceDays: 5, approvalRequired: true, version: 1, createdBy: hr.user._id });
  server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor = owner, route = '/check-ins', body, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals' + route, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
  }
  async function goal(extra = {}, definitions = [{}]) {
    const g = await insert(Goal, { organizationId: org._id, planId: plan._id, ownerEmployeeId: owner.employee._id,
      level: 'individual', title: 'Outcome ' + ++serial, description: '', standaloneReason: 'Independent outcome',
      status: 'draft', approval: 'not_submitted', aggregationMode: 'own_key_results',
      createdBy: hr.user._id, createdByEmployeeId: hr.employee._id, creationMode: 'assign',
      version: 1, approvalRevision: 0, checkInRevision: 0, currentSubmissionId: null,
      approvedSubmissionId: null, approvedVersion: null, reportedProgress: 0, verifiedProgress: 74.9, ...extra });
    const keys = [];
    for (const definition of definitions) keys.push(await insert(KeyResult, { organizationId: g.organizationId, planId: g.planId, goalId: g._id,
      title: 'APIs', type: 'increase', startValue: 0, targetValue: 3, currentValue: 0, checkInCount: 0,
      unit: 'APIs', evidenceRequired: true, createdBy: hr.user._id, ...definition }));
    return { g, keys, key: keys[0] };
  }
  async function transition(actor, g, action, extra = {}) {
    const row = await Goal.findById(g._id).lean();
    const paths = { submit: '/approval/submissions', decide: '/approval/submissions/' + row.currentSubmissionId + '/decision', activate: '/activate' };
    const r = await request(actor, '/objectives/' + g._id + paths[action],
      { expectedVersion: row.version, expectedApprovalRevision: row.approvalRevision, ...extra });
    assert.equal(r.status, 200, JSON.stringify(r.body)); return r;
  }
  async function ready(extra, definitions) {
    const f = await goal(extra, definitions);
    await transition(owner, f.g, 'submit'); await transition(manager, f.g, 'decide', { decision: 'approve', confirmed: true });
    await transition(owner, f.g, 'activate'); return f;
  }
  const path = f => '/objectives/' + f.g._id + '/key-results/' + f.key._id + '/check-ins';
  const input = (extra = {}) => ({ actual: 1, comment: 'Private progress note', evidenceLinks: ['https://example.test/private-proof'],
    expectedVersion: 1, expectedApprovalRevision: 3, expectedCheckInRevision: 0, ...extra });
  async function snapshot() {
    const result = {};
    for (const { name } of await mongoose.connection.db.listCollections().toArray())
      result[name] = await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray();
    return result;
  }
  // Each corruption/concurrency case owns an isolated database snapshot. Complete
  // Stage 12 Plan validation must not inherit deliberately corrupt prior fixtures.
  let caseSnapshot;
  t.beforeEach(async()=>{caseSnapshot=await snapshot();});
  t.afterEach(async()=>{
    for(const {name} of await mongoose.connection.db.listCollections().toArray()) {
      const collection=mongoose.connection.db.collection(name); await collection.deleteMany({});
      if(caseSnapshot[name]?.length) await collection.insertMany(caseSnapshot[name]);
    }
  });
  await t.test('actual approved/activated owner submits pending absolute achievement with atomic unrounded caches', async () => {
    const f = await ready({}, [{}, { title: 'Milestone', type: 'milestone', startValue: 0, targetValue: 1, currentValue: 0, unit: 'completion', evidenceRequired: false }]);
    const before = await Goal.findById(f.g._id).lean();
    const r = await request(owner, path(f), input()); assert.equal(r.status, 201, JSON.stringify(r.body));
    const data = r.body.data, stored = await Goal.findById(f.g._id).lean(), key = await KeyResult.findById(f.key._id).lean();
    assert.equal(r.cache, 'private, no-store'); assert.equal(data.simulated, false);
    assert.equal(data.krReportedProgress, 1 / 3 * 100); assert.equal(data.reportedProgress, (1 / 3 * 100) / 2);
    assert.equal(stored.reportedProgress, data.reportedProgress); assert.equal(stored.verifiedProgress, before.verifiedProgress);
    assert.equal(stored.version, before.version); assert.equal(stored.approvalRevision, before.approvalRevision);
    assert.equal(stored.checkInRevision, 1); assert.equal(stored.status, 'active');
    assert.equal(key.currentValue, 1); assert.equal(key.checkInCount, 1);
    const record = await GoalCheckIn.findOne({ goalId: f.g._id }).lean();
    assert.equal(record.status, 'pending'); assert.equal(String(record.ownerEmployeeId), String(owner.employee._id));
    assert.equal(String(record.actorEmployeeId), String(owner.employee._id)); assert.equal(String(record.updatedBy), String(owner.user._id));
    assert.notEqual(String(record.updatedBy), String(record.actorEmployeeId)); assert.equal(record.value, 1); assert.equal(record.previousValue, 0);
    assert.equal(record.sequence, 1); assert.equal(record.goalVersion, 1); assert.equal('verifiedActual' in record, false);
    const workspace = await request(); assert.equal(workspace.status, 200, JSON.stringify(workspace.body));
    const row = workspace.body.data.goals.find(g => g.id === String(f.g._id));
    assert.equal(row.canCheckIn, true); assert.equal(row.historyComplete, true); assert.equal(row.keyResults[0].canEdit, false);
    assert.equal(row.keyResults.find(k => k.id === String(f.key._id)).history[0].actual, 1);
    assert.equal(JSON.stringify(workspace.body).includes('updatedBy'), false);
    const detail = await request(owner, '/objectives/' + f.g._id); assert.equal(detail.body.data.reportedProgress, data.reportedProgress);
    const personal = await request(owner, '/my-goals?search=' + encodeURIComponent(f.g.title));
    assert.equal(personal.body.data.goals[0].reportedProgress, data.reportedProgress);
    const list = await request(owner, '/objectives?search=' + encodeURIComponent(f.g.title));
    assert.equal(list.body.data.objectives[0].reportedProgress, data.reportedProgress);
    const overview = await request(owner, '/overview'); assert.equal(overview.status, 200);
    assert.equal(overview.body.data.goals.find(g => g.id === String(f.g._id)).reportedProgress, data.reportedProgress);
  });
  await t.test('manager, HR, peers, client delegation and foreign/null-organization identities cannot write or see private history', async () => {
    const f = await ready(); const r = await request(owner, path(f), input()); assert.equal(r.status, 201);
    for (const actor of [manager, hr, peer]) {
      const w = await request(actor); assert.equal(w.status, 200);
      assert.equal(w.body.data.goals.some(g => g.id === String(f.g._id)), false);
      assert.equal(JSON.stringify(w.body).includes('private-proof'), false);
      assert.equal((await request(actor, path(f), input({ expectedCheckInRevision: 1 }))).status, 404);
    }
    for (const actor of [foreign, nullOrg]) assert.equal((await request(actor)).status, 403);
    assert.equal((await request(null)).status, 401);
    assert.equal((await request(owner, '/check-ins?employeeId=' + peer.employee._id)).status, 400);
    assert.equal((await request(owner, path(f), input({ delegateId: peer.employee._id }))).status, 400);
  });
  await t.test('all four canonical personally-owned scopes use the same writer', async () => {
    for (const level of ['organization', 'department', 'team', 'individual']) {
      const extra = { level, ...(level === 'organization' ? { standaloneReason: undefined } : {}), ...(level === 'department' ? { departmentId: dep._id } : level === 'team' ? { teamId: team._id } : {}) };
      const f = await ready(extra); const r = await request(owner, path(f), input()); assert.equal(r.status, 201, level + JSON.stringify(r.body));
    }
  });
  await t.test('incorrect KR relationship, malformed identifiers and client-controlled fields are rejected', async () => {
    const a = await ready(), b = await ready();
    assert.equal((await request(owner, '/objectives/' + a.g._id + '/key-results/' + b.key._id + '/check-ins', input())).status, 404);
    assert.equal((await request(owner, '/objectives/bad/key-results/bad/check-ins', input())).status, 404);
    for (const patch of [{ actual: '1' }, { actual: null }, { actual: 1e13 }, { submittedAt: '2027-01-01' },
      { progress: 100 }, { ownerId: peer.employee._id }, { status: 'accepted' }, { organizationId: org._id },
      { comment: 'x'.repeat(2001) }, { evidenceLinks: ['https://user:pass@example.test'] },
      { evidenceLinks: ['http://example.test'] }, { evidenceLinks: ['https://example.test/a b'] },
      { evidenceLinks: ['https://example.test/a\\b'] }, { evidenceLinks: [] }]) {
      const r = await request(owner, path(a), input(patch)); assert.equal(r.status, 400, JSON.stringify(r.body));
    }
    assert.equal(await GoalCheckIn.countDocuments({ goalId: a.g._id }), 0);
  });
  await t.test('increase, decrease and binary measurements retain raw overachievement and never complete Goals', async () => {
    const increase = await ready(); let r = await request(owner, path(increase), input({ actual: 20 }));
    assert.equal(r.body.data.record.actual, 20); assert.equal(r.body.data.krReportedProgress, 100);
    assert.equal((await Goal.findById(increase.g._id)).status, 'active');
    const decrease = await ready({}, [{ type: 'decrease', startValue: 20, targetValue: 5, currentValue: 20, unit: 'defects', evidenceRequired: false }]);
    r = await request(owner, path(decrease), input({ actual: 11, evidenceLinks: [] })); assert.equal(r.body.data.krReportedProgress, 60);
    const milestone = await ready({}, [{ type: 'milestone', startValue: 0, targetValue: 1, currentValue: 0, unit: 'completion', evidenceRequired: false }]);
    assert.equal((await request(owner, path(milestone), input({ actual: .5, evidenceLinks: [] }))).status, 400);
    r = await request(owner, path(milestone), input({ actual: 1, evidenceLinks: [] })); assert.equal(r.body.data.reportedProgress, 100);
    assert.equal((await Goal.findById(milestone.g._id)).verifiedProgress, 0);
  });
  await t.test('corrections append pending records and reference the latest submission without changing original data', async () => {
    const f = await ready(); const first = await request(owner, path(f), input({ actual: 2 }));
    const original = await GoalCheckIn.collection.findOne({ _id: new mongoose.Types.ObjectId(first.body.data.record.id) });
    const second = await request(owner, path(f), input({ actual: .5, correctsId: first.body.data.record.id, comment: 'Corrected count', expectedCheckInRevision: 1 }));
    assert.equal(second.status, 201, JSON.stringify(second.body)); assert.equal(second.body.data.record.status, 'pending');
    assert.equal(second.body.data.record.sequence, 2); assert.equal(second.body.data.record.actual, .5);
    assert.deepEqual(await GoalCheckIn.collection.findOne({ _id: original._id }), original);
    assert.equal((await request(owner, path(f), input({ correctsId: first.body.data.record.id, expectedCheckInRevision: 2 }))).status, 409);
    assert.equal((await request(owner, path(f), input({ correctsId: second.body.data.record.id, comment: ' ', expectedCheckInRevision: 2 }))).status, 409);
    await assert.rejects(GoalCheckIn.updateOne({ _id: original._id }, { value: 99 }), /insert-only/);
    const hydrated = await GoalCheckIn.findById(original._id); await assert.rejects(hydrated.save(), /insert-only/);
  });
  await t.test('explicit rejected history falls back by submission sequence and remains read-only to other users', async () => {
    const f = await ready(), one = await request(owner, path(f), input({ actual: 2 }));
    const two = await request(owner, path(f), input({ actual: 0, expectedCheckInRevision: 1 }));
    const decide = async (record, decision, expectedCheckInRevision) => request(manager, path(f) + '/' + record.body.data.record.id + '/decision',
      { decision, reason: 'Reviewed', confirmed: true, expectedVersion: 1, expectedApprovalRevision: 3, expectedCheckInRevision,
        expectedSequence: record.body.data.record.sequence });
    assert.equal((await decide(one, 'accepted', 2)).status, 200);
    assert.equal((await decide(two, 'rejected', 3)).status, 200);
    const w = await request(), row = w.body.data.goals.find(g => g.id === String(f.g._id));
    assert.equal(row.keyResults[0].reportedActual, 2); assert.equal(row.keyResults[0].history[0].status, 'rejected');
    const r = await request(owner, path(f), input({ actual: 1, correctsId: two.body.data.record.id, expectedCheckInRevision: 4 }));
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.record.sequence, 3);
  });
  await t.test('active Goal/Plan, complete history, configured timezone, approval proof and current versions are mandatory', async () => {
    const f = await ready();
    for (const patch of [{ expectedVersion: 2 }, { expectedApprovalRevision: 2 }, { expectedCheckInRevision: 1 }])
      assert.equal((await request(owner, path(f), input(patch))).status, 409);
    for (const status of ['draft', 'completed', 'cancelled']) {
      await Goal.updateOne({ _id: f.g._id }, { status }); assert.equal((await request(owner, path(f), input())).status, 409);
    }
    await Goal.updateOne({ _id: f.g._id }, { status: 'active' });
    for (const status of ['draft', 'closed', 'archived']) {
      await GoalPlan.updateOne({ _id: plan._id }, { status }); assert.equal((await request(owner, path(f), input())).status, 409);
    }
    await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' });
    await Organization.updateOne({ _id: org._id }, { $unset: { timezone: '' } });
    assert.equal((await request(owner, path(f), input())).body.code, 'BUSINESS_DATE_UNAVAILABLE');
    await Organization.updateOne({ _id: org._id }, { timezone: 'Asia/Colombo' });
    await KeyResult.updateOne({ _id: f.key._id }, { checkInCount: 1 });
    assert.equal((await request(owner, path(f), input())).status, 409);
    const w = await request(); assert.equal(w.body.data.goals.find(g => g.id === String(f.g._id)).keyResults[0].history, null);
    await KeyResult.updateOne({ _id: f.key._id }, { checkInCount: 0 });
    await Goal.updateOne({ _id: f.g._id }, { approvedVersion: 2 }); assert.equal((await request(owner, path(f), input())).status, 409);
    await Goal.updateOne({ _id: f.g._id }, { approvedVersion: 1 });
    await KeyResult.updateOne({ _id: f.key._id }, { targetValue: 5 }); assert.equal((await request(owner, path(f), input())).status, 409);
    await KeyResult.updateOne({ _id: f.key._id }, { targetValue: 3 });
    const stored = await Goal.findById(f.g._id).lean();
    await records.Activation.collection.deleteOne({ goalId: stored._id });
    assert.equal((await request(owner, path(f), input())).status, 409);
    assert.equal(await GoalCheckIn.countDocuments({ goalId: f.g._id }), 0);
  });
  await t.test('real HTTP business dates include Plan start, end and grace, rejecting both outside boundaries', async () => {
    const today = businessDate(new Date(), 'Asia/Colombo');
    const shift = n => new Date(Date.parse(today + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
    const f = await ready();
    for (const [startDate, endDate, graceDays, expected] of [
      [today, today, 0, 201], [shift(-5), shift(-2), 2, 201],
      [shift(1), shift(5), 0, 409], [shift(-5), shift(-2), 1, 409],
    ]) {
      await GoalPlan.updateOne({ _id: plan._id }, { startDate, endDate, graceDays });
      const current = await Goal.findById(f.g._id).lean();
      const r = await request(owner, path(f), input({ expectedCheckInRevision: current.checkInRevision })); assert.equal(r.status, expected, JSON.stringify(r.body));
    }
    await GoalPlan.updateOne({ _id: plan._id }, { startDate: '2000-01-01', endDate: '2099-12-31', graceDays: 5 });
  });
  await t.test('simultaneous HTTP appends with one revision commit exactly once, with unique sequence protection', async () => {
    const f = await ready(); const results = await Promise.all([request(owner, path(f), input()), request(owner, path(f), input({ actual: 2 }))]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    assert.equal(await GoalCheckIn.countDocuments({ goalId: f.g._id }), 1);
    assert.equal((await Goal.findById(f.g._id)).checkInRevision, 1);
    const r = await GoalCheckIn.findOne({ goalId: f.g._id }).lean();
    await assert.rejects(GoalCheckIn.collection.insertOne({ ...r, _id: new mongoose.Types.ObjectId() }), { code: 11000 });
  });
  await t.test('failure after actual insert rolls back history, caches and every authorization guard write', async () => {
    const f = await ready(), before = await snapshot();
    const entities = { ...models, GoalCheckIn: { find: GoalCheckIn.find.bind(GoalCheckIn),
      create: async (...args) => { await GoalCheckIn.create(...args); throw new Error('Forced insert failure'); } } };
    const service = createCheckInService({ repository: createCheckInRepository({ entities }) });
    await assert.rejects(service.submit(owner.auth, String(f.g._id), String(f.key._id), input()), /Forced insert failure/);
    assert.deepEqual(await snapshot(), before);
  });
  async function raced(change, restore, expectedStatus) {
    const f = await ready(), original = createTrustedLoaders().loadAuthorizedContext; let changed = false, loads = 0;
    const loader = async (...args) => {
      loads++; const c = await original(...args);
      if (!changed && args[2]) { changed = true; await change(f); }
      return c;
    };
    const repo = createCheckInRepository({ loadAuthorizedContext: loader,
      withAuthorizedWrite: createAuthorizedWrite({ models, loadAuthorizedContext: loader, authorize }) });
    try {
      await assert.rejects(createCheckInService({ repository: repo }).submit(owner.auth, String(f.g._id), String(f.key._id), input()),
        error => error.statusCode === expectedStatus);
      assert.ok(loads >= 2, 'Actual transaction conflict must reload authorization');
      assert.equal(await GoalCheckIn.countDocuments({ goalId: f.g._id }), 0);
    } finally { await restore(f); }
  }
  await t.test('actual write conflicts recheck Plan closure, User disablement and Employee organization changes', async () => {
    await raced(() => legacy.updatePlan(hr.auth, String(plan._id), { status: 'closed' }),
      () => GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }), 409);
    await raced(() => User.updateOne({ _id: owner.user._id }, { status: 'disabled' }),
      () => User.updateOne({ _id: owner.user._id }, { status: 'active' }), 401);
    await raced(() => Employee.updateOne({ _id: owner.employee._id }, { organizationId: new mongoose.Types.ObjectId() }),
      () => Employee.updateOne({ _id: owner.employee._id }, { organizationId: org._id }), 403);
  });
  await t.test('closure waits while the check-in transaction holds the shared Plan lock', async () => {
    const f = await ready(); let closing, closed = false;
    const entities = { ...models, GoalCheckIn: { find: GoalCheckIn.find.bind(GoalCheckIn), create: async (...args) => {
      closing = legacy.updatePlan(hr.auth, String(plan._id), { status: 'closed' }).then(() => { closed = true; });
      await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(closed, false);
      return GoalCheckIn.create(...args);
    } } };
    try {
      const r = await createCheckInService({ repository: createCheckInRepository({ entities }) }).submit(owner.auth, String(f.g._id), String(f.key._id), input());
      await closing; assert.equal(r.checkInRevision, 1); assert.equal((await GoalPlan.findById(plan._id)).status, 'closed');
    } finally { if (closing) await closing; await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }); }
  });
  await t.test('first check-in versus KR definition edit cannot produce a mixed approved definition', async () => {
    const f = await ready(), definition = { title: 'APIs', type: 'increase', baseline: 0, target: 5, unit: 'APIs', evidenceRequired: true, expectedVersion: 1 };
    const edit = createKeyResultsService({ repository: createKeyResultsRepository() }).edit(owner.auth, String(f.g._id), String(f.key._id), definition);
    const check = request(owner, path(f), input());
    const results = await Promise.allSettled([edit, check]);
    assert.equal(results[0].status, 'rejected'); assert.equal(results[0].reason.statusCode, 409);
    assert.equal(results[1].value.status, 201); assert.equal((await KeyResult.findById(f.key._id)).targetValue, 3);
  });
  await t.test('configured ancestor or non-own aggregation blocks writes without exposing parent identifiers', async () => {
    const parent = await goal({ level: 'organization', ownerEmployeeId: hr.employee._id, standaloneReason: undefined });
    const f = await ready({ parentGoalId: parent.g._id, standaloneReason: undefined });
    await Goal.collection.updateOne({ _id: parent.g._id }, { $set: { aggregationMode: 'children_only' } });
    const r = await request(owner, path(f), input()); assert.equal(r.status, 409); assert.equal(r.body.code, 'AGGREGATION_DEPENDENCY');
    assert.equal(JSON.stringify(r.body).includes(String(parent.g._id)), false);
    await Goal.collection.updateOne({ _id: parent.g._id }, { $set: { aggregationMode: 'own_key_results' } });
    await Goal.collection.updateOne({ _id: f.g._id }, { $set: { aggregationMode: 'blended' } });
    assert.equal((await request(owner, path(f), input())).status, 409);
  });
  await t.test('legacy history stays unavailable and the explicit migration initializes only unmeasured eligible Goals', async () => {
    const unmeasured = await goal(); await Goal.collection.updateOne({ _id: unmeasured.g._id }, { $unset: { checkInRevision: '' } });
    const measured = await goal(); await Goal.collection.updateOne({ _id: measured.g._id }, { $unset: { checkInRevision: '' } });
    const legacyRecord = await insert(GoalCheckIn, { organizationId: org._id, planId: plan._id, goalId: measured.g._id,
      keyResultId: measured.key._id, sequence: 1, previousValue: 0, value: 1, note: 'PRIVATE LEGACY', updatedBy: hr.user._id });
    const old = await GoalCheckIn.collection.findOne({ _id: legacyRecord._id }), before = await snapshot();
    const dry = await runMigration({ organizationId: org._id }); assert.equal(dry.mode, 'dry_run'); assert.deepEqual(await snapshot(), before);
    const applied = await runMigration({ organizationId: org._id, apply: true, provision: true }); assert.ok(applied.initialized >= 1);
    assert.equal((await Goal.findById(unmeasured.g._id)).checkInRevision, 0);
    assert.equal((await Goal.findById(measured.g._id)).checkInRevision, undefined);
    assert.deepEqual(await GoalCheckIn.collection.findOne({ _id: legacyRecord._id }), old);
    const w = await request(), row = w.body.data.goals.find(g => g.id === String(measured.g._id));
    assert.equal(row.historyComplete, false); assert.equal(row.keyResults[0].history, null);
    assert.equal(JSON.stringify(w.body).includes('PRIVATE LEGACY'), false);
  });
  await t.test('missing unique sequence index blocks writes, without repairing application storage automatically', async () => {
    const f = await ready(), index = (await GoalCheckIn.collection.listIndexes().toArray()).find(i => i.key.keyResultId && i.unique);
    await GoalCheckIn.collection.dropIndex(index.name);
    try { assert.equal((await request(owner, path(f), input())).status, 503); }
    finally { await GoalCheckIn.collection.createIndex({ keyResultId: 1, sequence: 1 }, { unique: true }); }
    assert.equal(await GoalCheckIn.countDocuments({ goalId: f.g._id }), 0);
  });
  await t.test('production legacy routes stay unmounted and retained old payload/history services cannot bypass safeguards', async () => {
    const f = await ready();
    assert.equal((await request(owner, '/key-results/' + f.key._id + '/check-ins', { value: 1 })).status, 404);
    await assert.rejects(legacy.createCheckIn(owner.auth, String(f.key._id), { value: 1 }), { statusCode: 409 });
    await assert.rejects(legacy.createCheckIn(manager.auth, String(f.key._id), input()), { statusCode: 404 });
    await assert.rejects(legacy.listCheckIns(hr.auth, String(f.key._id)), { statusCode: 409 });
    assert.equal(await GoalCheckIn.countDocuments({ goalId: f.g._id }), 0);
  });
  await t.test('ambiguous User-to-Employee mapping fails closed even with an HR role claim', async () => {
    const f = await ready();
    const index = (await User.collection.listIndexes().toArray()).find(i => i.unique && i.key.employee);
    const duplicate = new mongoose.Types.ObjectId();
    await User.collection.dropIndex(index.name);
    try {
      await User.collection.insertOne({ _id: duplicate, employee: owner.employee._id, email: 'ambiguous@example.test', status: 'active', role: 'hr' });
      assert.equal((await request(owner)).status, 403);
      assert.equal((await request(owner, path(f), input())).status, 403);
      assert.equal(await GoalCheckIn.countDocuments({ goalId: f.g._id }), 0);
    } finally {
      await User.collection.deleteOne({ _id: duplicate });
      await User.collection.createIndex({ employee: 1 }, { unique: true, sparse: true });
    }
  });
  await t.test('cross-organization KR association metadata blocks writes without reading foreign definitions', async () => {
    const f = await ready(), extraId = new mongoose.Types.ObjectId();
    try {
      await KeyResult.collection.insertOne({ ...f.key.toObject(), _id: extraId, organizationId: new mongoose.Types.ObjectId(), title: 'FOREIGN PRIVATE DEFINITION' });
      const w = await request(); assert.equal(w.status, 200, JSON.stringify(w.body));
      assert.equal(JSON.stringify(w.body).includes('FOREIGN PRIVATE DEFINITION'), false);
      const row = w.body.data.goals.find(g => g.id === String(f.g._id)); assert.equal(row.canCheckIn, false);
      assert.equal((await request(owner, path(f), input())).status, 409);
    } finally { await KeyResult.collection.deleteOne({ _id: extraId }); }
  });
  await t.test('a simulated lost receipt after a real committed transaction never replays the append', async () => {
    const f = await ready(), loaders = createTrustedLoaders();
    const guard = createAuthorizedWrite({ models, loadAuthorizedContext: loaders.loadAuthorizedContext, authorize });
    let calls = 0;
    const repository = createCheckInRepository({ ...loaders, withAuthorizedWrite: async (...args) => {
      calls++; await guard(...args);
      const error = Error('Injected loss after actual commit'); error.hasErrorLabel = label => label === 'UnknownTransactionCommitResult'; throw error;
    } });
    await assert.rejects(createCheckInService({ repository }).submit(owner.auth, String(f.g._id), String(f.key._id), input()),
      { code: 'UNCERTAIN_WRITE' });
    assert.equal(calls, 1); assert.equal(await GoalCheckIn.countDocuments({ goalId: f.g._id }), 1);
    assert.equal((await Goal.findById(f.g._id)).checkInRevision, 1);
    const w = await request(); const row = w.body.data.goals.find(g => g.id === String(f.g._id));
    assert.equal(row.keyResults[0].history.length, 1);
  });
  await t.test('the history sentinel rejects both GET and POST without returning a partial workspace', async () => {
    const f = await goal(), ids = Array.from({ length: 10001 }, () => new mongoose.Types.ObjectId());
    try {
      await GoalCheckIn.collection.insertMany(ids.map((_id, i) => ({ _id, organizationId: org._id, planId: plan._id,
        goalId: f.g._id, keyResultId: f.key._id, previousValue: 0, value: 0, sequence: i + 1, updatedBy: owner.user._id })));
      const w = await request(); assert.equal(w.status, 409); assert.equal(w.body.code, 'SIZE_LIMIT'); assert.equal('data' in w.body, false);
      const r = await request(owner, path(f), input()); assert.equal(r.status, 409); assert.equal(r.body.code, 'SIZE_LIMIT');
      assert.equal((await Goal.findById(f.g._id)).checkInRevision, 0);
    } finally { await GoalCheckIn.collection.deleteMany({ _id: { $in: ids } }); }
  });
  await t.test('the Goal sentinel rejects before loading a partial population', async () => {
    const ids = Array.from({ length: 2001 }, () => new mongoose.Types.ObjectId());
    try {
      await Goal.collection.insertMany(ids.map((_id, i) => ({ _id, organizationId: org._id, planId: plan._id,
        ownerEmployeeId: owner.employee._id, level: 'individual', title: 'Sentinel ' + i, status: 'draft', createdBy: hr.user._id })));
      const w = await request(); assert.equal(w.status, 409); assert.equal(w.body.code, 'SIZE_LIMIT'); assert.equal('data' in w.body, false);
    } finally { await Goal.collection.deleteMany({ _id: { $in: ids } }); }
  });

  await t.test('Goal detail and check-in capabilities respect existing inactive-unit access rules', async () => {
    const f = await ready({ level: 'team', teamId: team._id });
    await Team.updateOne({ _id: team._id }, { status: 'inactive' });
    try {
      const w = await request(); assert.equal(w.status, 200, JSON.stringify(w.body));
      const row = w.body.data.goals.find(g => g.id === String(f.g._id));
      assert.equal(row.canViewDetails, false); assert.equal(row.canCheckIn, false);
      assert.equal((await request(owner, path(f), input())).status, 403);
    } finally { await Team.updateOne({ _id: team._id }, { status: 'active' }); }
  });

});
