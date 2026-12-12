'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const mongoose = require('mongoose'), jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage11-isolated-integration-secret';
const app = require('../src/app');
const records = require('../src/modules/goals/models/approval-records');
const { VerificationDecision } = require('../src/modules/goals/models/verification-decision');
const { createVerificationRepository, createTrustedLoaders: verificationLoaders } = require('../src/modules/goals/services/verification.repository');
const { createVerificationService } = require('../src/modules/goals/services/verification.service');
const { authorize: authorizeVerification } = require('../src/modules/goals/services/verification.policy');
const { runMigration: runVerificationMigration } = require('../scripts/migrate-goal-verification');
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
const uri = process.env.GOALS_VERIFICATION_TEST_URI;
test('Stage 11 real HTTP/JWT/MongoDB independent verification, shared projections and concurrency', {
  skip: !uri && 'Set GOALS_VERIFICATION_TEST_URI to a distinct empty replica-set *_test database',
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const [key, value] of Object.entries(process.env)) if (/^GOALS_.*_TEST_URI$/.test(key) && key !== 'GOALS_VERIFICATION_TEST_URI') assert.notEqual(value, uri);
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

  const workspace = actor => request(actor, '/verification');
  async function submit(f, actual = 1, extra = {}) {
    const g = await Goal.findById(f.g._id).lean();
    const r = await request(owner, path(f), input({ actual, expectedCheckInRevision: g.checkInRevision, ...extra }));
    assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.record;
  }
  async function decide(f, r, decision = 'accepted', extra = {}, actor = manager) {
    const g = await Goal.findById(f.g._id).lean();
    return request(actor, path(f) + '/' + r.id + '/decision', { decision, reason: decision === 'rejected' ? 'Evidence does not establish achievement' : '',
      confirmed: true, expectedVersion: g.version, expectedApprovalRevision: g.approvalRevision,
      expectedCheckInRevision: g.checkInRevision, expectedSequence: r.sequence, ...extra });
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
  await t.test('independent HTTP acceptance atomically updates projections and immutable audit, preserving raw submission', async () => {
    const f = await ready({}, [{}, { title: 'Milestone', type: 'milestone', startValue: 0, targetValue: 1, currentValue: 0, unit: 'completion', evidenceRequired: false }]);
    const r = await submit(f, 2), before = await GoalCheckIn.findById(r.id).lean();
    const w = await workspace(manager); assert.equal(w.status, 200, JSON.stringify(w.body)); assert.equal(w.cache, 'private, no-store');
    const pending = w.body.data.requests.find(x => x.id === r.id);
    assert.equal(pending.canVerify, true); assert.equal(pending.canAccept, true); assert.equal(pending.actual, 2);
    assert.equal(pending.ownerId, String(owner.employee._id)); assert.equal(pending.actorId, String(owner.employee._id));
    assert.equal(pending.verifiedActual, null); assert.equal(pending.verificationStatus, 'unverified');
    const accepted = await decide(f, r); assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.data.krVerifiedProgress, 2 / 3 * 100); assert.equal(accepted.body.data.verifiedProgress, (2 / 3 * 100) / 2);
    const stored = await GoalCheckIn.findById(r.id).lean(); assert.deepEqual({ ...stored, status: before.status }, before);
    const audit = await VerificationDecision.findOne({ checkInId: r.id }).lean();
    assert.equal(audit.decision, 'accepted'); assert.equal(String(audit.verifierEmployeeId), String(manager.employee._id));
    assert.notEqual(String(audit.verifierUserId), String(audit.actorUserId));
    const goal = await Goal.findById(f.g._id).lean(), key = await KeyResult.findById(f.key._id).lean();
    assert.equal(goal.checkInRevision, 2); assert.equal(goal.version, 1); assert.equal(goal.approvalRevision, 3);
    assert.equal(goal.status, 'active'); assert.equal(goal.verificationStatus, 'partially_verified');
    assert.equal(key.checkInCount, 1); assert.equal(key.verifiedActual, 2);
    for (const op of [
      () => VerificationDecision.updateOne({ _id: audit._id }, { decision: 'rejected' }),
      () => VerificationDecision.deleteMany({ _id: audit._id }),
      () => GoalCheckIn.updateOne({ _id: stored._id }, { status: 'rejected' }),
    ]) await assert.rejects(op(), /insert-only/);
    await assert.rejects(VerificationDecision.collection.insertOne({ ...audit, _id: new mongoose.Types.ObjectId() }), { code: 11000 });
    const detail = (await request(owner, '/objectives/' + f.g._id)).body.data;
    assert.equal(detail.verifiedProgress, goal.verifiedProgress); assert.equal(detail.keyResults.find(k => k.id === String(f.key._id)).verifiedActual, 2);
    const my = (await request(owner, '/my-goals?search=' + encodeURIComponent(f.g.title))).body.data;
    assert.equal(my.goals[0].verifiedProgress, goal.verifiedProgress);
    const list = (await request(owner, '/objectives?search=' + encodeURIComponent(f.g.title))).body.data;
    assert.equal(list.objectives[0].verifiedProgress, goal.verifiedProgress);
    const alignment = (await request(owner, '/alignment?planId=' + plan._id)).body.data;
    assert.equal(alignment.goals.find(x => x.id === String(f.g._id)).verifiedProgress, goal.verifiedProgress);
    const overview = (await request(owner, '/overview')).body.data;
    assert.equal(overview.goals.find(x => x.id === String(f.g._id)).verifiedProgress, goal.verifiedProgress);
    const check = (await request()).body.data.goals.find(x => x.id === String(f.g._id));
    assert.equal(check.keyResults.find(k => k.id === String(f.key._id)).verifiedActual, 2);
  });
  await t.test('owner, submitting actor, unrelated management and foreign/ambiguous identities cannot verify or read private inboxes', async () => {
    const f = await ready(), r = await submit(f);
    for (const actor of [owner, hr]) assert.equal((await decide(f, r, 'accepted', {}, actor)).status, 403);
    assert.equal((await decide(f, r, 'accepted', {}, peer)).status, 404);
    for (const actor of [foreign, nullOrg]) assert.equal((await workspace(actor)).status, 403);
    assert.equal((await workspace(null)).status, 401);
    assert.equal((await workspace(peer)).body.data.requests.length, 0);
    const own = (await workspace(owner)).body.data.requests.find(x => x.id === r.id);
    assert.equal(own.canVerify, false);
    const none = await workspace(hr); assert.equal(none.body.data.requests.some(x => x.id === r.id), false);
    assert.equal(JSON.stringify(none.body).includes('private-proof'), false);
    // Test-only historical submitting-actor fixture; no delegation grant is introduced.
    await GoalCheckIn.collection.updateOne({ _id: new mongoose.Types.ObjectId(r.id) },
      { $set: { actorEmployeeId: manager.employee._id, updatedBy: manager.user._id } });
    assert.equal((await decide(f, r)).status, 403);
  });
  await t.test('revoked ordinary manager loses pending access and a replacement manager is not an automatic alternative', async () => {
    const f = await ready(), r = await submit(f);
    await Employee.updateOne({ _id: owner.employee._id }, { managerId: hr.employee._id });
    try {
      assert.equal((await decide(f, r)).status, 403);
      assert.equal((await workspace(manager)).body.data.requests.some(x => x.id === r.id), false);
      assert.equal((await decide(f, r, 'accepted', {}, hr)).status, 403);
    } finally { await Employee.updateOne({ _id: owner.employee._id }, { managerId: manager.employee._id }); }
    await User.updateOne({ _id: manager.user._id }, { status: 'disabled' });
    try { assert.equal((await decide(f, r)).status, 401); }
    finally { await User.updateOne({ _id: manager.user._id }, { status: 'active' }); }
  });
  await t.test('strict sequence/version/revision/confirmation/reason input and exact relationship checks', async () => {
    const f = await ready(), r = await submit(f), other = await ready();
    for (const patch of [{ confirmed: false }, { confirmed: undefined }, { decision: 'approve' }, { reason: 1 },
      { reason: 'x'.repeat(1001) }, { verifierId: hr.employee._id }, { actual: 2 }, { verifiedProgress: 100 },
      { decidedAt: '2027-01-01' }, { expectedSequence: 0 }, { expectedVersion: 0 }, { expectedCheckInRevision: .5 }])
      assert.equal((await decide(f, r, 'accepted', patch)).status, 400, JSON.stringify(patch));
    assert.equal((await decide(f, r, 'rejected', { reason: ' ' })).status, 400);
    for (const patch of [{ expectedSequence: 2 }, { expectedVersion: 2 }, { expectedApprovalRevision: 2 }, { expectedCheckInRevision: 0 }])
      assert.equal((await decide(f, r, 'accepted', patch)).status, 409);
    assert.equal((await request(manager, path(other) + '/' + r.id + '/decision', { decision: 'accepted', reason: '', confirmed: true,
      expectedSequence: 1, expectedVersion: 1, expectedApprovalRevision: 3, expectedCheckInRevision: 1 })).status, 404);
    assert.equal((await request(manager, '/verification?ownerId=' + owner.employee._id)).status, 400);
    assert.equal(await VerificationDecision.countDocuments({ checkInId: r.id }), 0);
  });
  await t.test('verification after submission window is allowed only while Goal and Plan remain active', async () => {
    const f = await ready(), r = await submit(f), today = businessDate(new Date(), 'Asia/Colombo');
    const yesterday = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
    await GoalPlan.updateOne({ _id: plan._id }, { endDate: yesterday, graceDays: 0 });
    try {
      assert.equal((await request(owner, path(f), input({ expectedCheckInRevision: 1 }))).status, 409);
      assert.equal((await decide(f, r)).status, 200);
    } finally { await GoalPlan.updateOne({ _id: plan._id }, { endDate: '2099-12-31', graceDays: 5 }); }
    const second = await submit(f);
    for (const status of ['closed', 'archived', 'draft']) {
      await GoalPlan.updateOne({ _id: plan._id }, { status }); assert.equal((await decide(f, second)).status, 409);
    }
    await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' });
    for (const status of ['completed', 'cancelled', 'draft']) {
      await Goal.updateOne({ _id: f.g._id }, { status }); assert.equal((await decide(f, second)).status, 409);
    }
    await Goal.updateOne({ _id: f.g._id }, { status: 'active' });
    await Goal.updateOne({ _id: f.g._id }, { approvedVersion: 2 }); assert.equal((await decide(f, second)).status, 409);
    await Goal.updateOne({ _id: f.g._id }, { approvedVersion: 1 });
  });
  await t.test('missing or unsafe evidence blocks acceptance but still permits an explained rejection', async () => {
    for (const evidenceLinks of [[], ['javascript:alert(1)'], ['https://u:p@example.test']]) {
      const f = await ready(), r = await submit(f);
      await GoalCheckIn.collection.updateOne({ _id: new mongoose.Types.ObjectId(r.id) }, { $set: { evidenceLinks } });
      const w = await workspace(manager), row = w.body.data.requests.find(x => x.id === r.id);
      assert.equal(row.canAccept, false); assert.equal(row.canReject, true);
      assert.equal((await decide(f, r)).body.code, 'INVALID_EVIDENCE');
      assert.equal((await decide(f, r, 'rejected')).status, 200);
      const goal = await Goal.findById(f.g._id).lean(); assert.equal(goal.verifiedProgress, 0); assert.equal(goal.verificationStatus, 'unverified');
      const detail = (await request(owner, '/objectives/' + f.g._id)).body.data;
      assert.equal(detail.keyResults[0].verifiedActual, null); assert.equal(detail.keyResults[0].reportedActual, null);
    }
  });
  await t.test('rejected corrections preserve the original and fall back; subsequent check-ins share the updated revision', async () => {
    const f = await ready(), first = await submit(f, 2); assert.equal((await decide(f, first)).status, 200);
    const original = await GoalCheckIn.collection.findOne({ _id: new mongoose.Types.ObjectId(first.id) });
    const correction = await submit(f, .5, { correctsId: first.id, comment: 'Corrected measurement' });
    assert.equal((await decide(f, correction, 'rejected')).status, 200);
    assert.deepEqual(await GoalCheckIn.collection.findOne({ _id: original._id }), original);
    const key = await KeyResult.findById(f.key._id).lean(); assert.equal(key.currentValue, 2); assert.equal(key.verifiedActual, 2);
    assert.equal((await Goal.findById(f.g._id)).checkInRevision, 4);
    const next = await submit(f, 1); assert.equal(next.sequence, 3); assert.equal((await Goal.findById(f.g._id)).checkInRevision, 5);
  });
  await t.test('latest accepted sequence wins over decision timestamp and verified progress may regress', async () => {
    const f = await ready(), first = await submit(f, 2), second = await submit(f, 1), newest = await submit(f, 0);
    assert.equal((await decide(f, first)).status, 200);
    assert.equal((await decide(f, newest)).status, 200);
    const older = await decide(f, second); assert.equal(older.status, 200); assert.equal(older.body.data.krVerifiedProgress, 0);
    const key = await KeyResult.findById(f.key._id).lean(); assert.equal(key.verifiedActual, 0);
    assert.equal(key.checkInCount, 3); assert.equal((await Goal.findById(f.g._id)).checkInRevision, 6);
  });
  await t.test('decreasing and milestone measurements use the same bounded unrounded verification calculation', async () => {
    const decrease = await ready({}, [{ type: 'decrease', startValue: 20, targetValue: 5, currentValue: 20, unit: 'defects', evidenceRequired: false }]);
    const r = await submit(decrease, 11, { evidenceLinks: [] }); assert.equal((await decide(decrease, r)).body.data.krVerifiedProgress, 60);
    const milestone = await ready({}, [{ type: 'milestone', startValue: 0, targetValue: 1, currentValue: 0, unit: 'completion', evidenceRequired: false }]);
    const m = await submit(milestone, 1, { evidenceLinks: [] }); assert.equal((await decide(milestone, m)).body.data.verifiedProgress, 100);
    assert.equal((await Goal.findById(milestone.g._id)).status, 'active');
    const over = await ready(), raw = await submit(over, 999); const accepted = await decide(over, raw);
    assert.equal(accepted.body.data.krVerifiedProgress, 100); assert.equal((await GoalCheckIn.findById(raw.id)).value, 999);
  });
  await t.test('concurrent terminal decisions commit once; stale and repeated decisions cannot append a second audit', async () => {
    const f = await ready(), r = await submit(f);
    const results = await Promise.all([decide(f, r), decide(f, r, 'rejected')]);
    assert.deepEqual(results.map(x => x.status).sort(), [200, 409]);
    assert.equal(await VerificationDecision.countDocuments({ checkInId: r.id }), 1);
    assert.equal((await Goal.findById(f.g._id)).checkInRevision, 2);
    assert.equal((await decide(f, r)).status, 409);
  });
  await t.test('concurrent manual submission and verification share one revision CAS and Plan guard', async () => {
    const f = await ready(), r = await submit(f);
    const results = await Promise.all([
      request(owner, path(f), input({ actual: 2, expectedCheckInRevision: 1 })),
      decide(f, r, 'accepted', { expectedCheckInRevision: 1 }),
    ]);
    assert.equal(results.filter(x => [200, 201].includes(x.status)).length, 1); assert.equal(results.filter(x => x.status === 409).length, 1);
    assert.equal((await Goal.findById(f.g._id)).checkInRevision, 2);
  });
  await t.test('failure after actual audit insertion rolls back terminal status, all projections and guard writes', async () => {
    const f = await ready(), r = await submit(f), before = await snapshot();
    const repository = createVerificationRepository({ VerificationDecision: { create: async (...args) => {
      await VerificationDecision.create(...args); throw Error('Injected audit failure');
    } } });
    await assert.rejects(createVerificationService({ repository }).decide(manager.auth, String(f.g._id), String(f.key._id), r.id,
      { decision: 'accepted', reason: '', confirmed: true, expectedVersion: 1, expectedApprovalRevision: 3, expectedCheckInRevision: 1, expectedSequence: 1 }), /Injected audit failure/);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('actual conflicting closure and revoked reporting relationship are reauthorized inside the guard', async () => {
    for (const kind of ['closure', 'report', 'verifier']) {
      const f = await ready(), r = await submit(f), original = verificationLoaders().loadAuthorizedContext; let changed = false, reads = 0;
      const loader = async (...args) => {
        reads++; const c = await original(...args);
        if (!changed && args[2]) { changed = true; if (kind === 'closure') await legacy.updatePlan(hr.auth, String(plan._id), { status: 'closed' });
          else if (kind === 'report') await Employee.updateOne({ _id: owner.employee._id }, { managerId: hr.employee._id });
          else await User.updateOne({ _id: manager.user._id }, { status: 'disabled' }); }
        return c;
      };
      const repository = createVerificationRepository({ loadAuthorizedContext: loader,
        withAuthorizedWrite: createAuthorizedWrite({ models, loadAuthorizedContext: loader, authorize: authorizeVerification }) });
      try {
        await assert.rejects(createVerificationService({ repository }).decide(manager.auth, String(f.g._id), String(f.key._id), r.id,
          { decision: 'accepted', reason: '', confirmed: true, expectedVersion: 1, expectedApprovalRevision: 3, expectedCheckInRevision: 1, expectedSequence: 1 }),
        e => [401, 403, 409].includes(e.statusCode));
        assert.ok(reads >= 2); assert.equal(await VerificationDecision.countDocuments({ checkInId: r.id }), 0);
      } finally { await GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }); await Employee.updateOne({ _id: owner.employee._id }, { managerId: manager.employee._id }); await User.updateOne({ _id: manager.user._id }, { status: 'active' }); }
    }
  });
  await t.test('terminal historical access survives reporting changes only while actual Goal access remains', async () => {
    const f = await ready(), r = await submit(f); assert.equal((await decide(f, r)).status, 200);
    await Employee.updateOne({ _id: owner.employee._id }, { managerId: hr.employee._id });
    try {
      const newer = await submit(f);
      const w = await workspace(manager); assert.ok(w.body.data.requests.some(x => x.id === r.id));
      assert.equal(w.body.data.requests.some(x => x.id === newer.id), false);
    } finally { await Employee.updateOne({ _id: owner.employee._id }, { managerId: manager.employee._id }); }
  });
  await t.test('legacy terminal strings without independent audit cannot establish verification or enable further writes', async () => {
    const f = await ready(), r = await submit(f);
    await GoalCheckIn.collection.updateOne({ _id: new mongoose.Types.ObjectId(r.id) }, { $set: { status: 'accepted' } });
    assert.equal((await decide(f, r)).status, 403);
    const check = (await request()).body.data.goals.find(x => x.id === String(f.g._id));
    assert.equal(check.historyComplete, false); assert.equal(check.verifiedProgress, null);
    const original = await GoalCheckIn.collection.findOne({ _id: new mongoose.Types.ObjectId(r.id) });
    const dry = await runVerificationMigration({ organizationId: org._id }); assert.equal(dry.mode, 'dry_run');
    assert.deepEqual(await GoalCheckIn.collection.findOne({ _id: original._id }), original);
  });
  await t.test('provisioning and migration are explicit; known pending history initializes Unverified without invented decisions', async () => {
    const f = await ready(); await submit(f);
    // Explicit legacy fixture: Stage 12 activation now initializes projections.
    await Goal.updateOne({_id:f.g._id},{$unset:{verificationStatus:'',verificationIncomplete:''}});
    const before = await snapshot(); await runVerificationMigration({ organizationId: org._id }); assert.deepEqual(await snapshot(), before);
    const applied = await runVerificationMigration({ organizationId: org._id, apply: true, provision: true });
    assert.ok(applied.initialized > 0); const g = await Goal.findById(f.g._id).lean();
    assert.equal(g.verificationStatus, 'unverified'); assert.equal(g.verifiedProgress, 0); assert.equal(g.checkInRevision, 1);
    assert.equal(await VerificationDecision.countDocuments({ goalId: f.g._id }), 0);
  });
  await t.test('missing unique decision index fails closed and legacy routes remain unmounted', async () => {
    const f = await ready(), r = await submit(f), index = (await VerificationDecision.collection.listIndexes().toArray()).find(i => i.unique && i.key.checkInId);
    await VerificationDecision.collection.dropIndex(index.name);
    try { assert.equal((await decide(f, r)).status, 503); }
    finally { await VerificationDecision.collection.createIndex({ checkInId: 1 }, { unique: true }); }
    assert.equal((await request(manager, '/key-results/' + f.key._id + '/check-ins/' + r.id + '/decision', {})).status, 404);
    assert.equal(await VerificationDecision.countDocuments({ checkInId: r.id }), 0);
  });
  await t.test('all canonical scopes use the same independently assigned verification policy', async () => {
    for (const level of ['organization', 'department', 'team', 'individual']) {
      const f = await ready({ level, ...(level === 'organization' ? { standaloneReason: undefined } : {}),
        ...(level === 'department' ? { departmentId: dep._id } : {}), ...(level === 'team' ? { teamId: team._id } : {}) });
      const r = await submit(f); const d = await decide(f, r); assert.equal(d.status, 200, level + JSON.stringify(d.body));
    }
  });
  await t.test('configured ancestor contribution prevents verification without exposing parent information', async () => {
    const parent = await goal({ level: 'organization', ownerEmployeeId: hr.employee._id, standaloneReason: undefined });
    const f = await ready({ parentGoalId: parent.g._id, standaloneReason: undefined }), r = await submit(f);
    await Goal.collection.updateOne({ _id: parent.g._id }, { $set: { aggregationMode: 'children_only' } });
    try {
      const d = await decide(f, r); assert.equal(d.status, 409); assert.equal(d.body.code, 'AGGREGATION_DEPENDENCY');
      assert.equal(JSON.stringify(d.body).includes(String(parent.g._id)), false);
    } finally { await Goal.collection.updateOne({ _id: parent.g._id }, { $set: { aggregationMode: 'own_key_results' } }); }
  });
  await t.test('a lost receipt injected after real commit returns uncertainty and never repeats the decision', async () => {
    const f = await ready(), r = await submit(f), loader = verificationLoaders().loadAuthorizedContext;
    const guard = createAuthorizedWrite({ models, loadAuthorizedContext: loader, authorize: authorizeVerification }); let calls = 0;
    const repository = createVerificationRepository({ loadAuthorizedContext: loader, withAuthorizedWrite: async (...args) => {
      calls++; await guard(...args); const e = Error('Injected receipt loss'); e.hasErrorLabel = x => x === 'UnknownTransactionCommitResult'; throw e;
    } });
    await assert.rejects(createVerificationService({ repository }).decide(manager.auth, String(f.g._id), String(f.key._id), r.id,
      { decision: 'accepted', reason: '', confirmed: true, expectedVersion: 1, expectedApprovalRevision: 3, expectedCheckInRevision: 1, expectedSequence: 1 }),
      { code: 'UNCERTAIN_WRITE' });
    assert.equal(calls, 1); assert.equal(await VerificationDecision.countDocuments({ checkInId: r.id }), 1);
    assert.equal((await GoalCheckIn.findById(r.id)).status, 'accepted');
    assert.equal((await workspace(manager)).body.data.requests.find(x => x.id === r.id).status, 'accepted');
  });
  await t.test('an oversized authorized inbox returns a limit error without a partial response', async () => {
    const f = await ready(), ids = Array.from({ length: 2001 }, () => new mongoose.Types.ObjectId());
    try {
      await GoalCheckIn.collection.insertMany(ids.map((_id, i) => ({ _id, organizationId: org._id, planId: plan._id, goalId: f.g._id,
        keyResultId: f.key._id, ownerEmployeeId: owner.employee._id, actorEmployeeId: owner.employee._id, updatedBy: owner.user._id,
        sequence: i + 1, previousValue: 0, value: 1, status: 'pending' })));
      const w = await workspace(manager); assert.equal(w.status, 409); assert.equal(w.body.code, 'SIZE_LIMIT'); assert.equal('data' in w.body, false);
    } finally { await GoalCheckIn.collection.deleteMany({ _id: { $in: ids } }); }
  });

  await t.test('verified summary projections fail closed on corrupt foreign associations without exposing their payload', async () => {
    const f = await ready(), r = await submit(f); assert.equal((await decide(f, r)).status, 200);
    const id = new mongoose.Types.ObjectId();
    try {
      await KeyResult.collection.insertOne({ ...f.key.toObject(), _id: id, organizationId: new mongoose.Types.ObjectId(), title: 'FOREIGN PRIVATE KR' });
      const list = await request(owner, '/objectives?search=' + encodeURIComponent(f.g.title));
      assert.equal(list.status, 200); assert.equal(list.body.data.objectives[0].verifiedProgress, null);
      assert.equal(JSON.stringify(list.body).includes('FOREIGN PRIVATE KR'), false);
    } finally { await KeyResult.collection.deleteOne({ _id: id }); }
    const before = await GoalCheckIn.findById(r.id).lean();
    await GoalCheckIn.collection.updateOne({ _id: before._id }, { $set: { organizationId: new mongoose.Types.ObjectId(), note: 'FOREIGN PRIVATE COMMENT' } });
    try {
      const list = await request(owner, '/objectives?search=' + encodeURIComponent(f.g.title));
      assert.equal(list.body.data.objectives[0].verifiedProgress, null);
      assert.equal(JSON.stringify(list.body).includes('FOREIGN PRIVATE COMMENT'), false);
    } finally { await GoalCheckIn.collection.updateOne({ _id: before._id }, { $set: { organizationId: before.organizationId, note: before.note } }); }
  });

  await t.test('an imported submitting actor without supported delegation provenance is not trusted', async () => {
    const f = await ready(), r = await submit(f);
    await GoalCheckIn.collection.updateOne({ _id: new mongoose.Types.ObjectId(r.id) },
      { $set: { actorEmployeeId: peer.employee._id, updatedBy: peer.user._id, actorName: 'Imported actor' } });
    const d = await decide(f, r); assert.equal(d.status, 409); assert.equal(d.body.code, 'HISTORY_UNAVAILABLE');
    assert.equal(await VerificationDecision.countDocuments({ checkInId: r.id }), 0);
    const own = await workspace(owner); assert.equal(own.body.data.availability, 'partially_unavailable');
    assert.ok(own.body.data.unavailableCount > 0);
  });

});
