'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const mongoose = require('mongoose'), jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'stage09-isolated-integration-secret';
const app = require('../src/app');
const records = require('../src/modules/goals/models/approval-records');
const { createApprovalRepository, createTrustedLoaders } = require('../src/modules/goals/services/approval.repository');
const { createApprovalService } = require('../src/modules/goals/services/approval.service');
const { runMigration } = require('../scripts/migrate-goal-approval');
const legacy = require('../src/modules/goals/services/goalservice');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  User: require('../src/modules/auth/models/usermodel'), Employee: require('../src/modules/auth/models/employee'),
  Department: require('../src/modules/organization/models/department'), Team: require('../src/modules/organization/models/team'),
  GoalPlan: require('../src/modules/goals/models/goalplan'), Goal: require('../src/modules/goals/models/goal'),
  KeyResult: require('../src/modules/goals/models/keyresult'), GoalCheckIn: require('../src/modules/goals/models/goalcheckin'),
};
const { Organization, User, Employee, Department, Team, GoalPlan, Goal, KeyResult, GoalCheckIn } = models;
const uri = process.env.GOALS_APPROVAL_TEST_URI;
test('Stage 09 real HTTP/JWT/Mongoose approval history, activation, migration and guarded concurrency', {
  skip: !uri && 'Set GOALS_APPROVAL_TEST_URI to a distinct empty replica-set *_test database',
}, async t => {
  assert.match(new URL(uri).pathname.slice(1), /^[a-zA-Z0-9_-]+_test$/);
  for (const name of ['GOALS_OVERVIEW_TEST_URI', 'GOALS_PLANS_TEST_URI', 'GOALS_CREATE_PLAN_TEST_URI', 'GOALS_OBJECTIVES_TEST_URI',
    'GOALS_CREATE_OBJECTIVE_TEST_URI', 'GOALS_KEY_RESULTS_TEST_URI', 'GOALS_ALIGNMENT_TEST_URI', 'GOALS_MY_GOALS_TEST_URI']) assert.notEqual(uri, process.env[name]);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  await require('./fixtures/history-test-context').install(t);
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(hello.setName || hello.msg === 'isdbgrid', 'Real transaction support required');
  let server, org; const created = new Map();
  const remember = (Model, id) => { if (!created.has(Model)) created.set(Model, new Set()); created.get(Model).add(String(id)); };
  t.after(async () => {
    try {
      if (server) await new Promise(resolve => server.close(resolve));
      // Native cleanup is restricted to these fixture IDs/organization in this empty *_test database.
      if (org) for (const Model of [records.Activation, records.Decision, records.Submission]) await Model.collection.deleteMany({ organizationId: org._id });
      for (const [Model, ids] of [...created].reverse()) await Model.collection.deleteMany({ _id: { $in: [...ids].map(id => new mongoose.Types.ObjectId(id)) } });
    } finally { await mongoose.disconnect(); }
  });
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) assert.equal(await mongoose.connection.db.collection(name).countDocuments(), 0, 'Refusing non-empty test database');
  for (const Model of Object.values(models)) { await Model.createCollection(); await Model.createIndexes(); }
  async function insert(Model, data) { const doc = await Model.create(data); remember(Model, doc._id); return doc; }
  org = await insert(Organization, { name: 'Stage09', code: 'S09' }); let serial = 0;
  async function person(role, extra = {}) {
    const n = ++serial;
    const employee = await insert(Employee, { organizationId: org._id, employeeNumber: 'S09-' + n, firstName: 'Person' + n, lastName: 'Safe',
      workEmail: 's09-' + n + '@example.test', personalEmail: 'PRIVATE@example.test', phone: 'PRIVATE-PHONE', ...extra });
    const user = await insert(User, { email: employee.workEmail, employee: employee._id, role, status: 'active' });
    await Employee.updateOne({ _id: employee._id }, { user: user._id });
    return { employee, user, auth: { id: String(user._id) }, token: jwt.sign({ id: String(user._id), role: 'admin' }, process.env.JWT_SECRET) };
  }
  const hr = await person('hr'), manager = await person('department_manager'), lead = await person('tech_lead');
  const stranger = await person('employee'), foreign = await person('employee', { organizationId: new mongoose.Types.ObjectId() });
  const nullOrg = await person('hr', { organizationId: null });
  const department = await insert(Department, { organizationId: org._id, name: 'Engineering', code: 'S09-D', headEmployeeId: manager.employee._id });
  const team = await insert(Team, { organizationId: org._id, name: 'Backend', code: 'S09-T', departmentId: department._id, teamLeadEmployeeId: lead.employee._id });
  await Employee.updateMany({ _id: { $in: [manager.employee._id, lead.employee._id] } }, { departmentId: department._id });
  const owner = await person('employee', { departmentId: department._id, teamId: team._id, managerId: manager.employee._id });
  const plan = await insert(GoalPlan, { organizationId: org._id, name: 'Delivery', startDate: '2027-01-01', endDate: '2027-06-30',
    status: 'active', createdBy: hr.user._id, approvalRequired: true, version: 1 });
  async function goal(extra = {}) {
    return insert(Goal, { organizationId: org._id, planId: plan._id, title: 'Outcome ' + ++serial, description: 'Safe description',
      level: 'individual', ownerEmployeeId: owner.employee._id, standaloneReason: 'PRIVATE-REASON', status: 'draft',
      creationMode: 'assign', createdByEmployeeId: hr.employee._id, createdBy: hr.user._id,
      approval: 'not_submitted', aggregationMode: 'own_key_results', reportedProgress: 0, verifiedProgress: null, version: 1,
      approvalRevision: 0, checkInRevision: 0, currentSubmissionId: null, approvedVersion: null, approvedSubmissionId: null, ...extra });
  }
  const root = await goal({ level: 'organization', ownerEmployeeId: hr.employee._id, standaloneReason: undefined, title: 'Organization root' });
  const parentDepartment = await goal({ level: 'department', departmentId: department._id, ownerEmployeeId: manager.employee._id,
    parentGoalId: root._id, standaloneReason: undefined, title: 'Department parent' });
  async function ready(extra = {}, definition = {}) {
    const g = await goal(extra);
    const key = await insert(KeyResult, { organizationId: g.organizationId, planId: g.planId, goalId: g._id, title: 'Deliver APIs',
      type: 'increase', startValue: 0, targetValue: 10, currentValue: 0, unit: 'APIs', evidenceRequired: true, checkInCount: 0, createdBy: hr.user._id, ...definition });
    return { g, key };
  }
  server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  async function request(actor = owner, route = '/approvals', body, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals' + route, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
  }
  async function mutate(actor, g, action, extra = {}, expected = {}) {
    const current = await Goal.findById(g._id).lean();
    const paths = { submit: '/approval/submissions', decide: '/approval/submissions/' + current.currentSubmissionId + '/decision',
      withdraw: '/approval/submissions/' + current.currentSubmissionId + '/withdraw', activate: '/activate' };
    return request(actor, '/objectives/' + g._id + paths[action], { expectedVersion: current.version, expectedApprovalRevision: current.approvalRevision, ...extra, ...expected });
  }
  const submit = async g => { const result = await mutate(owner, g, 'submit'); assert.equal(result.status, 200, JSON.stringify(result.body)); return Goal.findById(g._id).lean(); };
  const approve = async g => { const result = await mutate(manager, g, 'decide', { decision: 'approve', confirmed: true }); assert.equal(result.status, 200, JSON.stringify(result.body)); return result; };
  async function snapshot() {
    const result = {};
    for (const { name } of (await mongoose.connection.db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name))) {
      result[name] = await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray();
    }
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
  await t.test('storage initialization/indexes gate writes; GET remains read-only and reports blockers', async () => {
    // An empty reused test DB may retain indexes from an earlier successful run.
    try {
      const oldIndex = (await records.Decision.collection.listIndexes().toArray()).find(index => index.key.submissionId && index.unique);
      if (oldIndex) await records.Decision.collection.dropIndex(oldIndex.name);
    } catch (error) { if (error.code !== 26) throw error; }
    const { g } = await ready(), before = await Goal.findById(g._id).lean();
    const blocked = await mutate(owner, g, 'submit'); assert.equal(blocked.status, 503); assert.equal(blocked.body.code, 'APPROVAL_STORAGE_UNAVAILABLE');
    assert.deepEqual(await Goal.findById(g._id).lean(), before);
    const workspace = await request(); assert.equal(workspace.status, 200); assert.equal(workspace.cache, 'private, no-store');
    assert.equal(workspace.body.data.myGoals.find(row => row.id === String(g._id)).canSubmit, false);
    await records.provisionStorage(); assert.equal(await records.storageReady(), true);
  });
  await t.test('real submission persists an immutable server-built exact-version snapshot and independent Employee assignment', async () => {
    const { g, key } = await ready();
    const stored = await submit(g), s = await records.Submission.findById(stored.currentSubmissionId).lean();
    assert.equal(stored.status, 'draft'); assert.equal(stored.approval, 'pending'); assert.equal(stored.version, 1); assert.equal(stored.approvalRevision, 1);
    assert.equal(String(s.ownerEmployeeId), String(owner.employee._id)); assert.notEqual(String(s.ownerEmployeeId), String(owner.user._id));
    assert.equal(String(s.approverEmployeeId), String(manager.employee._id)); assert.equal(s.version, 1); assert.equal(s.snapshot.keyResults.length, 1);
    assert.equal(String(s.snapshot.keyResults[0].id), String(key._id)); assert.equal(s.snapshot.keyResults[0].target, 10);
    assert.equal(await records.Decision.countDocuments({ submissionId: s._id }), 0); assert.equal(await GoalCheckIn.countDocuments({ goalId: g._id }), 0);
    const view = await request(manager); const row = view.body.data.submissions.find(row => row.id === String(s._id));
    assert.equal(row.canDecide, true); assert.equal(row.approvalRevision, stored.approvalRevision);
    assert.equal(JSON.stringify(view.body).includes('PRIVATE-PHONE'), false); assert.equal(row.snapshot.parentId, undefined);
    assert.equal(row.snapshot.keyResults[0].id, undefined); assert.equal(row.organizationId, undefined);
  });
  await t.test('owner submission is supported for organization, department, team and individual Goals without approval exemptions', async () => {
    for (const [level, fields] of [['organization', { standaloneReason: undefined }],
      ['department', { departmentId: department._id, parentGoalId: root._id, standaloneReason: undefined }],
      ['team', { teamId: team._id, parentGoalId: parentDepartment._id, standaloneReason: undefined }], ['individual', {}]]) {
      const { g } = await ready({ level, ...fields }); const stored = await submit(g); assert.equal(stored.approval, 'pending', level);
      await approve(g); assert.equal((await mutate(owner, g, 'activate')).status, 200, level);
    }
  });
  await t.test('owner-only submission, independent assigned decision and current organization/identity are mandatory', async () => {
    const { g } = await ready();
    assert.equal((await mutate(hr, g, 'submit')).status, 403);
    assert.equal((await mutate(stranger, g, 'submit')).status, 404);
    assert.equal((await mutate(foreign, g, 'submit')).status, 403); assert.equal((await mutate(nullOrg, g, 'submit')).status, 403);
    await submit(g);
    for (const actor of [owner, hr]) assert.equal((await mutate(actor, g, 'decide', { decision: 'approve', confirmed: true })).status, 403);
    const unknown = await request(manager, '/objectives/' + new mongoose.Types.ObjectId() + '/activate', { expectedVersion: 1, expectedApprovalRevision: 0 });
    const hidden = await mutate(stranger, g, 'activate'); assert.equal(unknown.status, 404); assert.equal(hidden.status, 404); assert.deepEqual(hidden.body, unknown.body);
    const purpose = { token: jwt.sign({ id: String(owner.user._id), purpose: 'activation' }, process.env.JWT_SECRET) };
    assert.equal((await request(purpose)).status, 401);
    const paths = ['/approvals', '/objectives/' + g._id + '/approval/submissions', '/objectives/' + g._id + '/approval/submissions/' + g._id + '/decision',
      '/objectives/' + g._id + '/approval/submissions/' + g._id + '/withdraw', '/objectives/' + g._id + '/activate'];
    for (const route of paths) assert.equal((await request(null, route, route === '/approvals' ? undefined : {})).status, 401);
  });
  await t.test('missing/self/inactive ordinary superior blocks, with no automatic HR fallback or client approver selection', async () => {
    const noManager = await person('employee'), selfManager = await person('employee');
    await Employee.updateOne({ _id: selfManager.employee._id }, { managerId: selfManager.employee._id });
    for (const actor of [noManager, selfManager, hr]) {
      const { g } = await ready({ ownerEmployeeId: actor.employee._id, level: 'organization', standaloneReason: undefined });
      const result = await mutate(actor, g, 'submit'); assert.equal(result.status, 409); assert.equal(result.body.code, 'NO_APPROVER');
    }
    const { g } = await ready();
    assert.equal((await mutate(owner, g, 'submit', { approverId: String(hr.employee._id) })).status, 400);
    await User.updateOne({ _id: manager.user._id }, { status: 'disabled' });
    try { assert.equal((await mutate(owner, g, 'submit')).body.code, 'NO_APPROVER'); } finally { await User.updateOne({ _id: manager.user._id }, { status: 'active' }); }
  });
  await t.test('at least one complete own KR, valid alignment and known absence of all history are required', async () => {
    const noKeys = await goal(); assert.equal((await mutate(owner, noKeys, 'submit')).body.code, 'INVALID_MEASUREMENTS');
    const bad = await ready(); await KeyResult.collection.updateOne({ _id: bad.key._id }, { $unset: { evidenceRequired: '' } });
    assert.equal((await mutate(owner, bad.g, 'submit')).body.code, 'INVALID_MEASUREMENTS');
    const link = await ready({ parentGoalId: stranger.employee._id, standaloneReason: undefined });
    assert.equal((await mutate(owner, link.g, 'submit')).body.code, 'NOT_READY');
    const cached = await ready({}, { checkInCount: 0, currentValue: 4 });
    assert.equal((await mutate(owner, cached.g, 'submit')).body.code, 'HISTORY_LOCK');
    const history = await ready();
    await insert(GoalCheckIn, { organizationId: org._id, planId: plan._id, goalId: history.g._id, keyResultId: history.key._id,
      sequence: 1, previousValue: 0, value: 0, updatedBy: owner.user._id });
    assert.equal((await mutate(owner, history.g, 'submit')).body.code, 'HISTORY_LOCK');
    const wrong = await ready(); await KeyResult.collection.updateOne({ _id: wrong.key._id }, { $set: { organizationId: foreign.employee.organizationId } });
    assert.equal((await mutate(owner, wrong.g, 'submit')).body.code, 'NOT_READY');
  });
  await t.test('pending and approved drafts lock Stage 06 material edits; approval does not activate', async () => {
    const { g, key } = await ready(); await submit(g);
    const definition = { title: 'Changed', type: 'increase', baseline: 0, target: 20, unit: 'APIs', evidenceRequired: true, expectedVersion: 1 };
    assert.equal((await request(owner, '/objectives/' + g._id + '/key-results/' + key._id, definition, 'PATCH')).status, 409);
    await approve(g);
    const stored = await Goal.findById(g._id).lean(); assert.equal(stored.status, 'draft'); assert.equal(stored.approvedVersion, stored.version);
    assert.equal((await request(owner, '/objectives/' + g._id + '/key-results/' + key._id, definition, 'PATCH')).status, 409);
    assert.equal(await records.Activation.countDocuments({ goalId: g._id }), 0);
  });
  await t.test('activation is a separate exact-approved-version transition with immutable atomic audit and no measurements', async () => {
    const { g, key } = await ready(); await submit(g); await approve(g);
    const before = await KeyResult.findById(key._id).lean(), result = await mutate(owner, g, 'activate');
    assert.equal(result.status, 200, JSON.stringify(result.body)); assert.deepEqual(result.body.data, { simulated: false });
    const stored = await Goal.findById(g._id).lean(), audit = await records.Activation.findOne({ goalId: g._id }).lean();
    assert.equal(stored.status, 'active'); assert.equal(stored.version, 1); assert.equal(stored.approvalRevision, 3);
    assert.equal(String(audit.submissionId), String(stored.approvedSubmissionId)); assert.equal(String(audit.actorEmployeeId), String(owner.employee._id));
    const after = await KeyResult.findById(key._id).lean();
    assert.equal(after.__v, before.__v + 1); // Shared conflict guard, not a measurement change.
    delete after.__v; delete before.__v; assert.deepEqual(after, before);
    assert.equal(await GoalCheckIn.countDocuments({ goalId: g._id }), 0);
    assert.equal((await mutate(owner, g, 'activate')).status, 409);
    await assert.rejects(legacy.updateGoal(hr.auth, String(g._id), { status: 'active' }), { statusCode: 409 });
    await assert.rejects(legacy.createCheckIn(hr.auth, String(key._id), { value: 1 }), { statusCode: 409 });
    for (const actor of [manager, hr]) {
      const other = await ready(); await submit(other.g); await approve(other.g);
      assert.equal((await mutate(actor, other.g, 'activate')).status, 200);
      assert.equal(String((await records.Activation.findOne({ goalId: other.g._id })).actorEmployeeId), String(actor.employee._id));
    }
  });
  await t.test('draft Plans permit approval but only active Plans permit activation; closure prevents all transitions', async () => {
    const draftPlan = await insert(GoalPlan, { organizationId: org._id, name: 'Draft', startDate: '2027-01-01', endDate: '2027-06-30', status: 'draft', createdBy: hr.user._id });
    const { g } = await ready({ planId: draftPlan._id }); await submit(g); await approve(g);
    assert.equal((await mutate(owner, g, 'activate')).body.code, 'NOT_APPROVED');
    await legacy.updatePlan(hr.auth, String(draftPlan._id), { status: 'active' });
    assert.equal((await mutate(owner, g, 'activate')).status, 200);
    await legacy.updatePlan(hr.auth, String(draftPlan._id), { status: 'closed' });
    const other = await ready({ planId: draftPlan._id }); assert.equal((await mutate(owner, other.g, 'submit')).body.code, 'LOCKED');
  });
  await t.test('request changes/rejection require reasons and retain immutable snapshots across Stage 06 revision and resubmission', async () => {
    for (const decision of ['request_changes', 'reject']) {
      const { g, key } = await ready(); const pending = await submit(g);
      const original = await records.Submission.collection.findOne({ _id: pending.currentSubmissionId });
      assert.equal((await mutate(manager, g, 'decide', { decision, reason: '', confirmed: true })).status, 400);
      assert.equal((await mutate(manager, g, 'decide', { decision, reason: 'Clarify target', confirmed: true })).status, 200);
      const edit = await request(owner, '/objectives/' + g._id + '/key-results/' + key._id,
        { title: 'Revised APIs', type: 'increase', baseline: 0, target: 12, unit: 'APIs', evidenceRequired: true, expectedVersion: 1 }, 'PATCH');
      assert.equal(edit.status, 200, JSON.stringify(edit.body)); assert.equal(edit.body.data.version, 2);
      const next = await submit(g); assert.equal(next.approvalRevision, 3); assert.notEqual(String(next.currentSubmissionId), String(pending.currentSubmissionId));
      assert.deepEqual(await records.Submission.collection.findOne({ _id: pending.currentSubmissionId }), original);
      assert.equal(await records.Decision.countDocuments({ submissionId: pending.currentSubmissionId }), 1);
    }
  });
  await t.test('withdrawal preserves a terminal event, allows unchanged-content resubmission and rejects stale attempts/revisions', async () => {
    const { g } = await ready(); const first = await submit(g);
    assert.equal((await mutate(owner, g, 'withdraw')).status, 200);
    const event = await records.Decision.findOne({ submissionId: first.currentSubmissionId }).lean(); assert.equal(event.status, 'withdrawn');
    const next = await submit(g); assert.equal(next.version, first.version); assert.notEqual(String(next.currentSubmissionId), String(first.currentSubmissionId));
    const stale = await request(manager, '/objectives/' + g._id + '/approval/submissions/' + first.currentSubmissionId + '/decision',
      { expectedVersion: next.version, expectedApprovalRevision: next.approvalRevision, decision: 'approve', confirmed: true });
    assert.equal(stale.status, 409); assert.equal(stale.body.code, 'STALE_SUBMISSION');
    assert.equal((await mutate(manager, g, 'decide', { decision: 'approve', confirmed: true }, { expectedApprovalRevision: 1 })).body.code, 'STALE_VERSION');
  });
  await t.test('assigned manager must remain eligible; old pending assignment is hidden after reporting changes', async () => {
    const { g } = await ready(); const pending = await submit(g);
    await Employee.updateOne({ _id: owner.employee._id }, { managerId: hr.employee._id });
    try {
      assert.equal((await mutate(manager, g, 'decide', { decision: 'approve', confirmed: true })).status, 403);
      const workspace = await request(manager); assert.equal(workspace.body.data.submissions.some(row => row.id === String(pending.currentSubmissionId)), false);
      assert.equal((await mutate(owner, g, 'withdraw')).status, 200);
    } finally { await Employee.updateOne({ _id: owner.employee._id }, { managerId: manager.employee._id }); }
  });
  await t.test('workspace protects snapshots, dynamically redacts inaccessible alignment labels, and keeps stored history unchanged', async () => {
    const privateParent = await goal({ level: 'department', departmentId: department._id, ownerEmployeeId: lead.employee._id,
      parentGoalId: root._id, standaloneReason: undefined, title: 'PRIVATE-PARENT-LABEL' });
    const { g } = await ready({ parentGoalId: privateParent._id, standaloneReason: undefined }); const pending = await submit(g);
    const frozen = await records.Submission.collection.findOne({ _id: pending.currentSubmissionId });
    assert.equal(frozen.snapshot.alignmentLabel, 'PRIVATE-PARENT-LABEL');
    await Department.updateOne({ _id: department._id }, { headEmployeeId: hr.employee._id });
    await Employee.updateOne({ _id: manager.employee._id }, { departmentId: null });
    try {
      const workspace = await request(manager); assert.equal(workspace.status, 200, JSON.stringify(workspace.body));
      const row = workspace.body.data.submissions.find(row => row.id === String(pending.currentSubmissionId));
      assert.ok(row); assert.equal(row.snapshot.alignmentLabel, 'Parent unavailable');
      assert.equal(JSON.stringify(workspace.body).includes('PRIVATE-PARENT-LABEL'), false);
      assert.deepEqual(await records.Submission.collection.findOne({ _id: pending.currentSubmissionId }), frozen);
      assert.equal((await request(stranger)).body.data.submissions.length, 0);
    } finally {
      await Department.updateOne({ _id: department._id }, { headEmployeeId: manager.employee._id });
      await Employee.updateOne({ _id: manager.employee._id }, { departmentId: department._id });
    }
  });
  await t.test('snapshot/decision/audit models reject updates, replacement, deletion and saves; database uniqueness is real', async () => {
    const { g } = await ready(); const pending = await submit(g); await approve(g); assert.equal((await mutate(owner, g, 'activate')).status, 200);
    const s = await records.Submission.findById(pending.currentSubmissionId), event = await records.Decision.findOne({ submissionId: s._id });
    const audit = await records.Activation.findOne({ goalId: g._id });
    for (const [Model, doc] of [[records.Submission, s], [records.Decision, event], [records.Activation, audit]]) {
      const before = await Model.collection.findOne({ _id: doc._id });
      await assert.rejects(Model.updateOne({ _id: doc._id }, { $set: { version: 99 } }), /insert-only/);
      await assert.rejects(Model.replaceOne({ _id: doc._id }, before), /insert-only/);
      await assert.rejects(Model.deleteMany({ _id: doc._id }), /insert-only/);
      await assert.rejects(Model.bulkWrite([{ updateOne: { filter: { _id: doc._id }, update: { $set: { version: 99 } } } }]), /insert-only/);
      await assert.rejects(doc.save(), /insert-only/);
      assert.deepEqual(await Model.collection.findOne({ _id: doc._id }), before);
    }
    const duplicate = { ...event.toObject(), _id: new mongoose.Types.ObjectId() };
    await assert.rejects(records.Decision.collection.insertOne(duplicate), { code: 11000 });
    await assert.rejects(records.Activation.collection.insertOne({ ...audit.toObject(), _id: new mongoose.Types.ObjectId() }), { code: 11000 });
    assert.equal(await records.Decision.countDocuments({ submissionId: s._id }), 1);
  });
  await t.test('strict body/query allowlists, confirmation and ObjectId validation fail safely', async () => {
    const { g } = await ready(); await submit(g);
    for (const patch of [{ confirmed: false }, { decision: 'invalid' }, { reason: null }, { reason: 'x'.repeat(1001) }, { actorId: hr.user._id },
      { snapshot: {} }, { expectedVersion: '1' }, { expectedApprovalRevision: -1 }]) {
      assert.equal((await mutate(manager, g, 'decide', { decision: 'approve', confirmed: true, ...patch })).status, 400);
    }
    assert.equal((await request(owner, '/approvals?employeeId=' + owner.employee._id)).status, 400);
    assert.equal((await request(owner, '/objectives/bad/activate', { expectedVersion: 1, expectedApprovalRevision: 0 })).status, 404);
  });
  await t.test('no legacy activation or reopening bypass remains, including unversioned draft Goals', async () => {
    const old = await insert(Goal, { organizationId: org._id, planId: plan._id, title: 'Legacy', level: 'individual', ownerEmployeeId: owner.employee._id, createdBy: hr.user._id });
    await assert.rejects(legacy.updateGoal(hr.auth, String(old._id), { status: 'active' }), { statusCode: 409 });
    const { g } = await ready(); await submit(g); await approve(g);
    await Goal.collection.updateOne({ _id: g._id }, { $set: { title: 'Unversioned malicious change' } });
    assert.equal((await mutate(owner, g, 'activate')).body.code, 'NOT_APPROVED');
  });
  await t.test('competing terminal decisions commit once with one revision increment and one event', async () => {
    const { g } = await ready(); const pending = await submit(g), body = { expectedVersion: 1, expectedApprovalRevision: 1, decision: 'approve', confirmed: true };
    const route = '/objectives/' + g._id + '/approval/submissions/' + pending.currentSubmissionId + '/decision';
    const result = await Promise.all([request(manager, route, body), request(manager, route, { ...body, decision: 'reject', reason: 'Competing decision' })]);
    assert.deepEqual(result.map(row => row.status).sort(), [200, 409]);
    assert.equal(await records.Decision.countDocuments({ submissionId: pending.currentSubmissionId }), 1);
    const stored = await Goal.findById(g._id).lean(); assert.equal(stored.approvalRevision, 2); assert.equal(stored.status, 'draft');
  });
  await t.test('withdrawal and decision race to one terminal state without losing historical submission', async () => {
    const { g } = await ready(); const pending = await submit(g), path = '/objectives/' + g._id + '/approval/submissions/' + pending.currentSubmissionId;
    const base = { expectedVersion: 1, expectedApprovalRevision: 1 };
    const result = await Promise.all([request(owner, path + '/withdraw', base), request(manager, path + '/decision', { ...base, decision: 'approve', confirmed: true })]);
    assert.deepEqual(result.map(row => row.status).sort(), [200, 409]);
    assert.equal(await records.Decision.countDocuments({ submissionId: pending.currentSubmissionId }), 1);
    assert.ok(await records.Submission.findById(pending.currentSubmissionId)); assert.equal((await Goal.findById(g._id)).approvalRevision, 2);
  });
  await t.test('submission and KR edits share the guard: old-version submit or pending edit loses', async () => {
    const { g, key } = await ready();
    const results = await Promise.all([
      request(owner, '/objectives/' + g._id + '/approval/submissions', { expectedVersion: 1, expectedApprovalRevision: 0 }),
      request(owner, '/objectives/' + g._id + '/key-results/' + key._id,
        { expectedVersion: 1, title: 'Raced APIs', type: 'increase', baseline: 0, target: 20, unit: 'APIs', evidenceRequired: true }, 'PATCH'),
    ]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    const stored = await Goal.findById(g._id).lean();
    if (stored.approval === 'pending') assert.equal(stored.version, 1); else assert.equal(stored.version, 2);
  });
  async function forcedRace(queryAction, g, change, restore, expectedCode) {
    const loaders = createTrustedLoaders(); let changed = false, reads = 0;
    const load = async (...args) => {
      reads++; const c = await loaders.loadAuthorizedContext(...args);
      if (!changed) { changed = true; await change(); }
      return c;
    };
    const service = createApprovalService({ repository: createApprovalRepository({ loadAuthorizedContext: load }) });
    const stored = await Goal.findById(g._id).lean();
    try {
      await assert.rejects(service.mutate(queryAction === 'decide' ? manager.auth : owner.auth, String(g._id), queryAction,
        { expectedVersion: stored.version, expectedApprovalRevision: stored.approvalRevision,
          ...(queryAction === 'decide' ? { decision: 'approve', confirmed: true } : {}) }, stored.currentSubmissionId ? String(stored.currentSubmissionId) : undefined),
      error => error.code === expectedCode || error.statusCode === expectedCode);
      assert.ok(reads >= 2, 'Actual transaction retry must reload changed context');
    } finally { await restore(); }
  }
  await t.test('actual Plan closure conflict rechecks lifecycle and rolls back submission', async () => {
    const { g } = await ready();
    await forcedRace('submit', g, () => legacy.updatePlan(hr.auth, String(plan._id), { status: 'closed' }),
      () => GoalPlan.updateOne({ _id: plan._id }, { status: 'active' }), 'LOCKED');
    assert.equal(await records.Submission.countDocuments({ goalId: g._id }), 0); assert.equal((await Goal.findById(g._id)).approvalRevision, 0);
  });
  await t.test('actual approver disablement and reporting changes conflict with the guarded decision', async () => {
    const { g } = await ready(); await submit(g);
    await forcedRace('decide', g, () => User.updateOne({ _id: manager.user._id }, { status: 'disabled' }),
      () => User.updateOne({ _id: manager.user._id }, { status: 'active' }), 401);
    await forcedRace('decide', g, () => Employee.updateOne({ _id: owner.employee._id }, { managerId: hr.employee._id }),
      () => Employee.updateOne({ _id: owner.employee._id }, { managerId: manager.employee._id }), 'FORBIDDEN');
    assert.equal(await records.Decision.countDocuments({ goalId: g._id }), 0);
  });
  await t.test('shared Plan guard prevents an activation based on stale absence of first-history records', async () => {
    const { g, key } = await ready(); await submit(g); await approve(g);
    await forcedRace('activate', g, async () => {
      await mongoose.connection.transaction(async session => {
        await GoalPlan.updateOne({ _id: plan._id }, { $inc: { writeVersion: 1 } }, { session });
        const check = new mongoose.Types.ObjectId(); remember(GoalCheckIn, check);
        await GoalCheckIn.create([{ _id: check, organizationId: org._id, planId: plan._id, goalId: g._id, keyResultId: key._id,
          sequence: 1, previousValue: 0, value: 1, updatedBy: owner.user._id }], { session });
      });
    }, async () => {}, 'HISTORY_LOCK');
    assert.equal((await Goal.findById(g._id)).status, 'draft'); assert.equal(await records.Activation.countDocuments({ goalId: g._id }), 0);
  });
  await t.test('activation audit failure rolls back lifecycle, workflow revision, dependency versions and all records', async () => {
    const { g } = await ready(); await submit(g); await approve(g);
    const before = await snapshot();
    const repository = createApprovalRepository({ recordActivation: async () => { throw new Error('Simulated audit insert failure'); } });
    const service = createApprovalService({ repository });
    const current = await Goal.findById(g._id).lean();
    await assert.rejects(service.mutate(owner.auth, String(g._id), 'activate',
      { expectedVersion: current.version, expectedApprovalRevision: current.approvalRevision }), /Simulated audit/);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('submission insert failure after Goal CAS rolls back state and all dependency writes', async () => {
    const { g } = await ready(); const before = await snapshot(), original = records.Submission.create;
    records.Submission.create = async () => { throw new Error('Simulated submission insert failure'); };
    try {
      const service = createApprovalService({ repository: createApprovalRepository() });
      await assert.rejects(service.mutate(owner.auth, String(g._id), 'submit', { expectedVersion: 1, expectedApprovalRevision: 0 }), /Simulated submission/);
    } finally { records.Submission.create = original; }
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('migration dry-run is read-only; explicit apply initializes only eligible drafts and never invents approval/history', async () => {
    const clean = await ready(), pending = await ready({ approval: 'pending' }), approved = await ready({ approval: 'approved' });
    for (const g of [clean.g, pending.g, approved.g]) await Goal.collection.updateOne({ _id: g._id },
      { $unset: { approvalRevision: '', currentSubmissionId: '', approvedVersion: '', approvedSubmissionId: '' } });
    const original = await Goal.collection.findOne({ _id: clean.g._id }), before = await snapshot();
    const report = await runMigration({ organizationId: org._id }); assert.equal(report.mode, 'dry_run'); assert.ok(report.classifications.eligible >= 1);
    assert.deepEqual(await snapshot(), before);
    const oldWorkspace = await request(owner); const oldRow = oldWorkspace.body.data.myGoals.find(row => row.id === String(clean.g._id));
    assert.equal(oldRow.approvalRevision, null); assert.equal(oldRow.canSubmit, false);
    const applied = await runMigration({ organizationId: org._id, apply: true }); assert.ok(applied.initialized >= 1);
    const migrated = await Goal.collection.findOne({ _id: clean.g._id });
    assert.equal(migrated.version, original.version); assert.equal(migrated.approval, 'not_submitted'); assert.equal(migrated.status, 'draft');
    assert.equal(migrated.approvalRevision, 0); assert.equal(migrated.currentSubmissionId, null); assert.equal(migrated.approvedVersion, null);
    assert.equal(migrated.updatedAt.getTime(), original.updatedAt.getTime());
    assert.equal((await Goal.collection.findOne({ _id: approved.g._id })).approvalRevision, undefined);
    assert.equal((await Goal.collection.findOne({ _id: pending.g._id })).approvalRevision, undefined);
    assert.equal(await records.Submission.countDocuments({ goalId: clean.g._id }), 0);
    await submit(clean.g);
  });
  await t.test('dropping the unique terminal index disables writes until explicit provisioning restores it', async () => {
    const { g } = await ready(); const index = (await records.Decision.collection.listIndexes().toArray()).find(index => index.key.submissionId && index.unique);
    await records.Decision.collection.dropIndex(index.name);
    try {
      const before = await Goal.findById(g._id).lean(), result = await mutate(owner, g, 'submit');
      assert.equal(result.status, 503); assert.deepEqual(await Goal.findById(g._id).lean(), before);
    } finally { await records.provisionStorage(); }
    for (const [Model, field] of [[User, 'employee'], [Employee, 'user']]) {
      const identityIndex = (await Model.collection.listIndexes().toArray()).find(index => index.unique && index.key[field]);
      await Model.collection.dropIndex(identityIndex.name);
      try { assert.equal((await mutate(owner, g, 'submit')).status, 503); }
      finally { await Model.createIndexes(); }
    }
    await submit(g);
  });
  await t.test('foreign/dangling submission pointers are not disclosed and cannot authorize transitions', async () => {
    const { g } = await ready(), foreignId = new mongoose.Types.ObjectId();
    await records.Submission.collection.insertOne({ _id: foreignId, organizationId: foreign.employee.organizationId, goalId: g._id,
      ownerEmployeeId: foreign.employee._id, approverEmployeeId: foreign.employee._id, snapshot: { title: 'PRIVATE-FOREIGN-SNAPSHOT' } });
    remember(records.Submission, foreignId);
    await Goal.collection.updateOne({ _id: g._id }, { $set: { approval: 'pending', approvalRevision: 1, currentSubmissionId: foreignId } });
    const workspace = await request(owner); assert.equal(workspace.status, 200, JSON.stringify(workspace.body));
    const row = workspace.body.data.myGoals.find(row => row.id === String(g._id)); assert.equal(row.currentSubmissionId, null);
    assert.equal(JSON.stringify(workspace.body).includes(String(foreignId)), false); assert.equal(JSON.stringify(workspace.body).includes('PRIVATE-FOREIGN'), false);
    assert.equal((await mutate(owner, g, 'withdraw')).status, 409);
  });
  await t.test('workspace reads and denied writes leave every document and lock counter unchanged', async () => {
    const { g } = await ready(); const before = await snapshot();
    for (const actor of [owner, manager, hr, stranger, foreign, nullOrg, null]) await request(actor);
    await mutate(hr, g, 'submit'); await request(owner, '/approvals?ownerId=' + owner.employee._id);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test('a complete workspace larger than 2000 rows fails without truncation', async () => {
    const bulk = await person('employee', { managerId: manager.employee._id });
    const docs = Array.from({ length: 2001 }, (_, index) => ({ _id: new mongoose.Types.ObjectId(), organizationId: org._id,
      planId: plan._id, ownerEmployeeId: bulk.employee._id, title: 'Bulk ' + index, level: 'individual', status: 'draft', createdBy: hr.user._id }));
    for (const doc of docs) remember(Goal, doc._id); await Goal.collection.insertMany(docs);
    const result = await request(bulk); assert.equal(result.status, 409); assert.equal(result.body.code, 'SIZE_LIMIT'); assert.equal(result.body.data, undefined);
  });
});
