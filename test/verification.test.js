require('node:test').beforeEach(t => require('./fixtures/history-test-context').mockHistory(t));
'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {contentHash,material}=require('../src/modules/goals/services/approval.policy');
const {createVerificationService}=require('../src/modules/goals/services/verification.service');
const {createVerificationRepository}=require('../src/modules/goals/services/verification.repository');
const {createVerificationController}=require('../src/modules/goals/controllers/verification.controller');
const {registerVerificationRoutes}=require('../src/modules/goals/routes/verification.routes');
const {payloadHash,validateHistory}=require('../src/modules/goals/services/measurement-history');
const {CheckInError}=require('../src/modules/goals/services/check-in.validation');
const id=n=>n.toString(16).padStart(24,'0');
function context() {
  const g = { id: id(1), organizationId: id(2), ownerId: id(3), planId: id(4), parentId: null,
    title: 'Outcome', description: '', scope: 'individual', status: 'active', approval: 'approved',
    version: 1, approvalRevision: 3, checkInRevision: 0, currentSubmissionId: null,
    approvedSubmissionId: id(8), approvedVersion: 1, aggregationMode: 'own_key_results' };
  const key = { id: id(5), goalId: g.id, organizationId: g.organizationId, planId: g.planId,
    title: 'APIs', type: 'increase', baseline: 0, target: 3, unit: 'APIs', evidenceRequired: true,
    currentValue: 0, checkInCount: 0, history: [] };
  const c = { goal: g, rawGoal: { creationMode: 'assign', createdByEmployeeId: id(9), ...g },
    organizationId: g.organizationId, employeeId: g.ownerId, employeeName: 'Employee A',
    actor: { user: { _id: id(6) } }, visible: true, canCheckIn: true, storageReady: true,
    historyComplete: true, definitionComplete: true, historyCount: 0, noConfiguredAncestorContribution: true,
    plan: { id: g.planId, status: 'active', startDate: '2027-01-01', endDate: '2027-06-30', graceDays: 5 },
    businessDate: '2027-03-15', now: new Date('2027-03-15T08:00:00Z'), pendingCount: 0, dependencies: [],
    keyResults: [key, { ...structuredClone(key), id: id(7), title: 'Defects', type: 'decrease',
      baseline: 20, target: 5, unit: 'defects', evidenceRequired: false, currentValue: 20 }] };
  c.submission = { _id: id(8), goalId: g.id, organizationId: g.organizationId, planId: g.planId,
    ownerEmployeeId: g.ownerId, submittedByEmployeeId: g.ownerId, submittedByUserId: id(6), approverEmployeeId: id(10),
    version: 1, approvalRevision: 1, submittedAt: new Date('2027-03-14T00:00:00Z'),
    snapshot: { ...material(g, c.keyResults), keyResults: material(g, c.keyResults).keyResults } };
  c.submission.contentHash = contentHash(c);
  c.decision = { submissionId: id(8), goalId: g.id, organizationId: g.organizationId, version: 1,
    approvalRevision: 2, status: 'approved', actorEmployeeId: id(10), actorUserId: id(11), decidedAt: new Date('2027-03-14T01:00:00Z') };
  c.activation = { submissionId: id(8), goalId: g.id, organizationId: g.organizationId, version: 1,
    approvalRevision: 3, actorEmployeeId: g.ownerId, actorUserId: id(6), activatedAt: new Date('2027-03-14T02:00:00Z') };
  return c;
}

function fixture() {
  const c = context();
  c.employeeId = id(10); c.employeeName = 'Manager'; c.ownerName = 'Employee A';
  c.actor = { user: { _id: id(11) } }; c.assignedVerifier = { id: id(10), userId: id(11), eligible: true, dependencies: [] };
  c.canViewDetails = true; c.verificationSupported = true; c.historyCount = 1; c.goal.checkInRevision = 1;
  c.verificationDecisions = [];
  const r = { id: id(100), goalId: c.goal.id, krId: c.keyResults[0].id, planId: c.goal.planId,
    organizationId: c.organizationId, ownerId: c.goal.ownerId, actorId: c.goal.ownerId, actorUserId: id(6),
    actorName: 'Employee A', goalVersion: 1, sequence: 1, actual: 2, comment: 'Submitted count',
    evidenceLinks: ['https://example.test/proof'], status: 'pending', correctsId: null, submittedAt: '2027-03-15T07:00:00.000Z' };
  c.keyResults[0].history = [r]; c.keyResults[0].currentValue = 2; c.keyResults[0].checkInCount = 1;
  return c;
}
const input = patch => ({ decision: 'accepted', reason: '', confirmed: true, expectedVersion: 1,
  expectedApprovalRevision: 3, expectedCheckInRevision: 1, expectedSequence: 1, ...patch });
function setup(c = fixture()) {
  const commits = [];
  const service = createVerificationService({ repository: {
    withWriteContext: async (actor, query, work) => work(c, async change => { commits.push(change); }),
    listAuthorized: async () => ({ self: { id: c.employeeId, name: c.employeeName }, complete: true,
      requests: [{ context: c, key: c.keyResults[0], record: c.keyResults[0].history[0] }] }),
  } });
  return { c, commits, service, run: patch => service.decide({ id: id(11) }, c.goal.id, c.keyResults[0].id, id(100), input(patch)) };
}
function terminal(c, r, revision = 2) {
  return { checkInId: r.id, goalId: r.goalId, keyResultId: r.krId, planId: r.planId, organizationId: r.organizationId,
    ownerEmployeeId: r.ownerId, actorEmployeeId: r.actorId, actorUserId: r.actorUserId, verifierEmployeeId: id(10),
    verifierUserId: id(11), verifierName: 'Manager', decision: r.status, reason: 'Reviewed', goalVersion: 1,
    sequence: r.sequence, checkInRevision: revision, decidedAt: new Date('2027-03-15T07:30:00Z'), payloadHash: payloadHash(r) };
}
test('accept and reject calculate independent means without changing submitted fields or definition revisions', async () => {
  for (const decision of ['accepted', 'rejected']) {
    const f = setup(), original = structuredClone(f.c.keyResults[0].history[0]);
    const r = await f.run({ decision, reason: decision === 'rejected' ? 'Evidence insufficient' : '' });
    assert.equal(r.checkInRevision, 2); assert.equal(r.simulated, false);
    assert.equal(r.verifiedProgress, decision === 'accepted' ? (2 / 3 * 100) / 2 : 0);
    assert.equal(r.reportedProgress, r.verifiedProgress); assert.deepEqual(f.c.keyResults[0].history[0], original);
    assert.equal(f.c.goal.version, 1); assert.equal(f.c.goal.approvalRevision, 3);
    assert.equal(f.commits[0].audit.payloadHash, payloadHash(original)); assert.equal(f.commits[0].audit.verifierEmployeeId, id(10));
    if (decision === 'rejected') assert.equal(f.commits[0].projections.keys[0].verifiedActual, null);
  }
});
for (const [name, patch] of [
  ['unknown identity', { verifierId: id(55) }], ['progress injection', { verifiedProgress: 100 }],
  ['payload change', { actual: 9 }], ['date injection', { decidedAt: '2027-01-01' }],
  ['missing confirmation', { confirmed: false }], ['invalid decision', { decision: 'approve' }],
  ['blank rejection', { decision: 'rejected', reason: ' ' }], ['long reason', { reason: 'x'.repeat(1001) }],
  ['nontext reason', { reason: 1 }], ['zero sequence', { expectedSequence: 0 }],
  ['numeric string', { expectedCheckInRevision: '1' }], ['negative revision', { expectedCheckInRevision: -1 }],
  ['unsafe integer', { expectedVersion: Number.MAX_SAFE_INTEGER + 1 }],
  ['stale sequence', { expectedSequence: 2 }], ['stale definition', { expectedVersion: 2 }],
  ['stale approval', { expectedApprovalRevision: 2 }], ['stale workflow', { expectedCheckInRevision: 0 }],
]) test('reject ' + name + ' before commit', async () => {
  const f = setup(); await assert.rejects(f.run(patch)); assert.equal(f.commits.length, 0);
});
for (const [name, change] of [
  ['owner', c => { c.employeeId = c.goal.ownerId; c.assignedVerifier.id = c.employeeId; }],
  ['submitter', c => c.keyResults[0].history[0].actorId = c.employeeId],
  ['submitting User', c => c.keyResults[0].history[0].actorUserId = c.actor.user._id],
  ['unrelated verifier', c => c.assignedVerifier.id = id(99)], ['revoked verifier', c => c.assignedVerifier.eligible = false],
  ['cross organization', c => c.goal.organizationId = id(99)], ['closed Plan', c => c.plan.status = 'closed'],
  ['archived Plan', c => c.plan.status = 'archived'], ['inactive Goal', c => c.goal.status = 'completed'],
  ['wrong approved version', c => c.goal.approvedVersion = 2], ['pending approval', c => c.goal.currentSubmissionId = id(99)],
  ['missing activation', c => c.activation = null], ['altered definition', c => c.keyResults[0].target = 5],
  ['unsupported aggregation', c => c.noConfiguredAncestorContribution = false], ['partial history', c => c.historyComplete = false],
  ['missing index', c => c.verificationSupported = false], ['foreign record', c => c.keyResults[0].history[0].organizationId = id(99)],
  ['unsupported terminal label', c => c.keyResults[0].history[0].status = 'accepted'],
]) test('fail closed: ' + name, async () => {
  const f = setup(); change(f.c); await assert.rejects(f.run()); assert.equal(f.commits.length, 0);
});
test('verification ignores current submission window but retains active Plan requirement', async () => {
  const f = setup(); f.c.businessDate = '2099-12-31'; f.c.plan.endDate = '2027-01-01';
  assert.equal((await f.run()).decision, 'accepted');
});
test('missing or unsafe evidence permits rejection but not acceptance', async () => {
  for (const links of [[], ['javascript:alert(1)'], ['https://u:p@example.test']]) {
    const f = setup(); f.c.keyResults[0].history[0].evidenceLinks = links;
    await assert.rejects(f.run(), { code: 'INVALID_EVIDENCE' });
    assert.equal((await f.run({ decision: 'rejected', reason: 'Unsafe evidence' })).decision, 'rejected');
  }
});
test('latest accepted sequence wins even when a later decision concerns an older submission', async () => {
  const c = fixture(), first = c.keyResults[0].history[0], newer = { ...first, id: id(101), sequence: 2, actual: 1, status: 'accepted' };
  c.keyResults[0].history.push(newer); c.keyResults[0].checkInCount = 2; c.keyResults[0].currentValue = 1;
  c.historyCount = 2; c.goal.checkInRevision = 3; c.verificationDecisions = [terminal(c, newer, 3)];
  const r = await setup(c).run({ expectedCheckInRevision: 3 }); assert.equal(r.krVerifiedProgress, 1 / 3 * 100);
});
test('accepted provenance, revision totals and immutable payload fingerprint are mandatory', () => {
  const c = fixture(), r = c.keyResults[0].history[0]; r.status = 'accepted'; c.goal.checkInRevision = 2;
  c.verificationDecisions = [terminal(c, r)]; assert.equal(validateHistory(c), true);
  for (const patch of [{ payloadHash: 'bad' }, { verifierEmployeeId: r.ownerId }, { sequence: 2 }, { checkInRevision: 3 }]) {
    const clone = structuredClone(c); Object.assign(clone.verificationDecisions[0], patch); assert.throws(() => validateHistory(clone));
  }
  const duplicate = structuredClone(c); duplicate.verificationDecisions.push(duplicate.verificationDecisions[0]); assert.throws(() => validateHistory(duplicate));
});
test('workspace uses safe projection and marks no accepted achievement as Unverified', async () => {
  const f = setup(), w = await f.service.list({ id: id(11) });
  assert.equal(w.requests[0].canVerify, true); assert.equal(w.requests[0].verifiedActual, null);
  assert.equal(w.requests[0].verificationStatus, 'unverified'); assert.equal(w.requests[0].verifiedProgress, 0);
  for (const key of ['organizationId', 'actorUserId', 'verifierUserId', 'parentId', 'payloadHash']) assert.equal(key in w.requests[0], false);
  await assert.rejects(f.service.list({ id: id(11) }, { employeeId: id(3) }), { statusCode: 400 });
  await assert.rejects(f.service.list(null), { statusCode: 401 });
});
test('route registration is authenticated and controller hides unexpected prerequisite details', async () => {
  const calls = [], auth = () => {}, controller = { list() {}, decide() {} };
  registerVerificationRoutes({ get: (...a) => calls.push(a), post: (...a) => calls.push(a) }, auth, controller);
  assert.deepEqual(calls.map(c => c[0]), ['/verification', '/objectives/:goalId/key-results/:krId/check-ins/:checkInId/decision']);
  assert.equal(calls.every(c => c[1] === auth), true);
  const res = { set() {}, status(n) { this.code = n; return this; }, json(data) { this.body = data; return this; } };
  await createVerificationController({ list: async () => { throw new CheckInError(503, 'VERIFICATION_STORAGE_UNAVAILABLE', 'Internal collection data'); } })
    .list({ user: {}, query: {} }, res, e => { throw e; });
  assert.equal(res.code, 503); assert.doesNotMatch(res.body.message, /Internal collection/);
});
test('repository rejects fake sessions and never replays an uncertain write', async () => {
  const loaders = { loadAuthorizedContext: async () => fixture(), loadAuthorizedWorkspace: async () => ({}) };
  const fake = createVerificationRepository({ ...loaders, withAuthorizedWrite: async (a, q, work) => work(fixture(), {}) });
  await assert.rejects(fake.withWriteContext({}, {}, () => {}), { statusCode: 503 });
  let calls = 0;
  const uncertain = createVerificationRepository({ ...loaders, withAuthorizedWrite: async () => {
    calls++; const e = Error('Injected'); e.hasErrorLabel = x => x === 'UnknownTransactionCommitResult'; throw e;
  } });
  await assert.rejects(uncertain.withWriteContext({}, {}, () => {}), { code: 'UNCERTAIN_WRITE' }); assert.equal(calls, 1);
});
test('complete workspace sentinel and 8MiB response limit never yield partial success', async () => {
  const c = fixture();
  const tooMany = createVerificationService({ repository: { withWriteContext() {}, listAuthorized: async () => ({
    complete: true, self: { id: c.employeeId, name: c.employeeName }, requests: Array(2001).fill({}) }) } });
  await assert.rejects(tooMany.list({ id: id(11) }), { code: 'SIZE_LIMIT' });
  const f = setup(); f.c.keyResults[0].history[0].comment = 'x'.repeat(9 * 1024 * 1024);
  await assert.rejects(f.service.list({ id: id(11) }), { code: 'SIZE_LIMIT' });
});
