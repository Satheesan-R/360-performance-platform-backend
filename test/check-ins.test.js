require('node:test').beforeEach(t => require('./fixtures/history-test-context').mockHistory(t));
'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const mongoose = require('mongoose');
const v = require('../src/modules/goals/services/check-in.validation');
const policy = require('../src/modules/goals/services/check-in.policy');
const { contentHash, material } = require('../src/modules/goals/services/approval.policy');
const { createCheckInService, projectGoal } = require('../src/modules/goals/services/check-in.service');
const { createCheckInRepository } = require('../src/modules/goals/services/check-in.repository');
const { createCheckInController } = require('../src/modules/goals/controllers/check-in.controller');
const { registerCheckInRoutes } = require('../src/modules/goals/routes/check-in.routes');
const id = n => n.toString(16).padStart(24, '0');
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
const input = extra => ({ actual: 1, comment: 'Update', evidenceLinks: ['https://example.test/report'],
  expectedVersion: 1, expectedApprovalRevision: 3, expectedCheckInRevision: 0, ...extra });
function setup(c = context()) {
  const commits = [];
  const service = createCheckInService({ repository: { listAuthorized: async () => ({ self: { id: c.employeeId, name: c.employeeName }, contexts: [c] }),
    withWriteContext: async (actor, query, work) => work(c, async change => { commits.push(change); }) }, newId: () => id(100) });
  return { c, commits, service, submit: extra => service.submit({ id: id(6) }, c.goal.id, c.keyResults[0].id, input(extra)) };
}
function record(c, k, sequence, actual, status = 'pending', extra = {}) {
  return { id: id(100 + sequence), krId: k.id, goalId: c.goal.id, organizationId: c.organizationId,
    planId: c.goal.planId, ownerId: c.goal.ownerId, actorId: c.employeeId, actorUserId: id(6),
    actorName: c.employeeName, goalVersion: c.goal.version, sequence, actual, status, comment: '',
    evidenceLinks: k.evidenceRequired ? ['https://example.test/proof'] : [], correctsId: null,
    submittedAt: '2027-03-15T07:00:00.000Z', ...extra };
}
test('increase/decrease/milestone progress clamps without rounding and preserves raw absolute values', () => {
  const k = context().keyResults[0];
  assert.equal(v.progress(1, k), (1 / 3 * 100)); assert.equal(v.progress(9, k), 100); assert.equal(v.progress(-2, k), 0);
  assert.equal(v.progress(11, context().keyResults[1]), 60);
  const milestone = { ...k, type: 'milestone', baseline: 0, target: 1, unit: 'completion' };
  assert.equal(v.progress(1, milestone), 100); assert.throws(() => v.progress(.5, milestone));
  assert.throws(() => v.progress(1, { ...k, target: 0 }));
});
test('business timezone is configured on the server, with inclusive dates/grace and real calendar validation', () => {
  assert.equal(v.businessDate(new Date('2027-01-01T20:00:00Z'), 'Asia/Colombo'), '2027-01-02');
  assert.equal(v.businessDate(new Date('2027-01-01T20:00:00Z'), 'America/New_York'), '2027-01-01');
  for (const zone of [undefined, '', 'Invalid/Zone']) assert.throws(() => v.businessDate(new Date(), zone));
  const p = context().plan;
  for (const day of ['2027-01-01', '2027-06-30', '2027-07-05']) assert.equal(v.inWindow(p, day), true);
  for (const day of ['2026-12-31', '2027-07-06', '2027-02-30']) assert.equal(v.inWindow(p, day), false);
  for (const graceDays of [undefined, -1, .5, 366]) assert.equal(v.inWindow({ ...p, graceDays }, '2027-03-15'), false);
});
test('evidence is HTTPS only, deduplicated, bounded and never fetched', () => {
  for (const url of ['http://example.test', 'javascript:alert(1)', 'https://u:p@example.test', 'https://example.test/a b', 'https://example.test/a\\b', 'https:/example.test', 'https://example.test/' + 'x'.repeat(2048)]) assert.equal(v.safeEvidenceLink(url), false, url);
  assert.deepEqual(v.parse(input({ evidenceLinks: [' https://example.test/a ', 'https://example.test/a'] })).evidenceLinks, ['https://example.test/a']);
});
test('optional comment/evidence default explicitly and required evidence is enforced by the KR policy', () => {
  const raw = input(); delete raw.comment; delete raw.evidenceLinks;
  assert.equal(v.parse(raw).comment, ''); assert.deepEqual(v.parse(raw).evidenceLinks, []);
  assert.throws(() => v.parse(raw, context().keyResults[0]), { code: 'EVIDENCE_REQUIRED' });
});
test('pending append changes only check-in revision and reported values, with unrounded own mean', async () => {
  const f = setup(), before = structuredClone(f.c);
  const r = await f.submit();
  assert.equal(r.record.status, 'pending'); assert.equal(r.record.actual, 1); assert.equal(r.record.sequence, 1);
  assert.equal(r.krReportedProgress, (1 / 3 * 100)); assert.equal(r.reportedProgress, ((1 / 3 * 100)) / 2);
  assert.equal(r.checkInRevision, 1); assert.equal(r.simulated, false);
  assert.deepEqual(f.c, before); assert.equal(f.commits.length, 1);
  assert.equal('verifiedProgress' in f.commits[0], false); assert.equal('version' in f.commits[0], false);
});
test('raw overachievement survives progress clamping', async () => {
  const r = await setup().submit({ actual: 1234 }); assert.equal(r.record.actual, 1234); assert.equal(r.krReportedProgress, 100);
});
for (const [name, patch] of [
  ['numeric strings', { actual: '1' }], ['null actual', { actual: null }], ['infinity', { actual: Infinity }],
  ['NaN', { actual: NaN }], ['over limit', { actual: 1e12 + 1 }], ['identity override', { ownerId: id(55) }],
  ['organization override', { organizationId: id(55) }], ['client date', { submittedAt: '2027-01-01' }],
  ['client progress', { reportedProgress: 100 }], ['accepted status', { status: 'accepted' }],
  ['long comment', { comment: 'x'.repeat(2001) }], ['nontext comment', { comment: 1 }],
  ['too many links', { evidenceLinks: Array(6).fill('https://example.test') }],
  ['nontext evidence', { evidenceLinks: [1] }], ['no required evidence', { evidenceLinks: [] }],
  ['invalid correction', { correctsId: 'bad' }], ['stale definition', { expectedVersion: 2 }],
  ['stale approval', { expectedApprovalRevision: 2 }], ['stale history', { expectedCheckInRevision: 1 }],
  ['fractional revision', { expectedCheckInRevision: .5 }], ['unsafe revision', { expectedVersion: Number.MAX_SAFE_INTEGER + 1 }],
]) test('reject ' + name + ' without committing', async () => {
  const f = setup(); await assert.rejects(f.submit(patch)); assert.equal(f.commits.length, 0);
});
for (const [name, change] of [
  ['manager or delegate without policy', c => { c.employeeId = id(99); c.delegationValid = true; }],
  ['cross organization', c => c.goal.organizationId = id(99)], ['draft Goal', c => c.goal.status = 'draft'],
  ['closed Plan', c => c.plan.status = 'closed'], ['archived Plan', c => c.plan.status = 'archived'],
  ['missing timezone date', c => c.businessDate = null], ['outside grace', c => c.businessDate = '2027-07-06'],
  ['pending submission', c => c.goal.currentSubmissionId = id(99)], ['unresolved attempt', c => c.pendingCount = 1],
  ['wrong approved version', c => c.goal.approvedVersion = 2], ['missing activation', c => c.activation = null],
  ['wrong activation revision', c => c.activation.approvalRevision = 2],
  ['non-independent employee', c => c.decision.actorEmployeeId = c.goal.ownerId],
  ['non-independent User', c => c.decision.actorUserId = c.submission.submittedByUserId],
  ['modified frozen content', c => c.submission.snapshot.title = 'Changed'],
  ['modified live definition', c => c.keyResults[0].target = 5],
  ['non-own aggregation', c => c.goal.aggregationMode = 'children_only'],
  ['ancestor contribution', c => c.noConfiguredAncestorContribution = false],
  ['partial history', c => c.historyComplete = false], ['missing check-in revision', c => delete c.goal.checkInRevision],
  ['unprovisioned storage', c => c.storageReady = false],
  ['foreign KR', c => c.keyResults[0].organizationId = id(99)],
  ['counter mismatch', c => c.keyResults[0].checkInCount = 1],
]) test('fail closed: ' + name, async () => {
  const f = setup(); change(f.c); await assert.rejects(f.submit()); assert.equal(f.commits.length, 0);
});
test('historical independent approval does not depend on selecting a new current approver', () => {
  const c = context(); c.approver = null; assert.equal(policy.approvedActivation(c), true);
});
test('latest non-rejected sequence determines reported values and corrections reference latest even if rejected', async () => {
  const c = context(), k = c.keyResults[1];
  k.history = [record(c, k, 1, 5, 'accepted'), record(c, k, 2, 20, 'rejected')];
  k.checkInCount = 2; k.currentValue = 5; c.historyCount = 2; c.goal.checkInRevision = 4;
  c.verificationDecisions = k.history.map((r, i) => ({ checkInId: r.id, goalId: r.goalId, keyResultId: r.krId, planId: r.planId,
    organizationId: r.organizationId, ownerEmployeeId: r.ownerId, actorEmployeeId: r.actorId, actorUserId: r.actorUserId,
    verifierEmployeeId: id(10), verifierUserId: id(11), verifierName: 'Manager', decision: r.status, reason: 'Reviewed',
    goalVersion: r.goalVersion, sequence: r.sequence, checkInRevision: 3 + i, decidedAt: new Date('2027-03-15T07:30:00Z'),
    payloadHash: require('../src/modules/goals/services/measurement-history').payloadHash(r) }));
  const f = setup(c), r = await f.submit({ expectedCheckInRevision: 4 });
  assert.equal(r.reportedProgress, ((1 / 3 * 100) + 100) / 2);
  const correcting = setup(); const first = correcting.c.keyResults[0];
  first.history = [record(correcting.c, first, 1, 2)]; first.currentValue = 2; first.checkInCount = 1;
  correcting.c.historyCount = 1; correcting.c.goal.checkInRevision = 1;
  const original = structuredClone(first.history);
  const corrected = await correcting.submit({ actual: .5, correctsId: first.history[0].id, comment: 'Recounted', expectedCheckInRevision: 1 });
  assert.equal(corrected.record.sequence, 2); assert.equal(corrected.record.correctsId, first.history[0].id);
  assert.deepEqual(first.history, original);
  await assert.rejects(correcting.submit({ correctsId: first.history[0].id, comment: ' ', expectedCheckInRevision: 1 }));
});
test('history gaps, duplicates, legacy status, invalid references and inconsistent caches block submission', () => {
  for (const change of [
    r => r.sequence = 2, r => delete r.status, r => r.organizationId = id(99),
    r => r.actorId = null, r => r.correctsId = id(99), r => r.evidenceLinks = [1],
    r => r.actual = '1', r => r.submittedAt = null,
  ]) {
    const c = context(), k = c.keyResults[0], r = record(c, k, 1, 1);
    change(r); k.history = [r]; k.checkInCount = 1; k.currentValue = 1; c.historyCount = 1; c.goal.checkInRevision = 1;
    assert.throws(() => policy.validateHistory(c));
  }
});
test('workspace projects nullable legacy metadata and unavailable history without leaking internal identity', async () => {
  const f = setup(), w = await f.service.list({ id: id(6) });
  assert.equal(w.goals[0].canCheckIn, true); assert.equal(w.goals[0].reportedProgress, 0);
  assert.equal(w.goals[0].keyResults[0].reportedActual, 0); assert.equal(w.goals[0].keyResults[0].canEdit, false);
  assert.equal('organizationId' in w.goals[0], false); assert.equal('actorUserId' in w.goals[0], false);
  f.c.historyComplete = false; delete f.c.goal.checkInRevision;
  const row = projectGoal(f.c);
  assert.equal(row.canCheckIn, false); assert.equal(row.checkInRevision, null);
  assert.equal(row.keyResults[0].history, null); assert.equal(row.reportedProgress, null);
  await assert.rejects(f.service.list({ id: id(6) }, { ownerId: id(55) }), { statusCode: 400 });
  await assert.rejects(f.service.list(null), { statusCode: 401 });
});
test('repository rejects fake sessions and duplicate commit callbacks', async () => {
  const repository = createCheckInRepository({ loadAuthorizedContext: async () => context(), loadAuthorizedWorkspace: async () => ({}),
    withAuthorizedWrite: async (auth, query, work) => work(context(), {}) });
  await assert.rejects(repository.withWriteContext({}, {}, () => {}), { statusCode: 503 });
});
test('only two authenticated routes are registered and the controller returns private safe errors', async () => {
  const calls = [], auth = () => {}, controller = { list() {}, submit() {} };
  registerCheckInRoutes({ get: (...args) => calls.push(args), post: (...args) => calls.push(args) }, auth, controller);
  assert.deepEqual(calls.map(call => call[0]), ['/check-ins', '/objectives/:goalId/key-results/:krId/check-ins']);
  assert.equal(calls.every(call => call[1] === auth), true);
  const res = { set(k, value) { assert.equal(value, 'private, no-store'); }, status(value) { this.code = value; return this; }, json(value) { this.body = value; return this; } };
  const c = createCheckInController({ list: async () => { throw new v.CheckInError(503, 'UNCERTAIN_WRITE', 'secret internals'); } });
  await c.list({ user: {}, query: {} }, res, error => { throw error; });
  assert.equal(res.code, 503); assert.equal(res.body.code, 'UNCERTAIN_WRITE'); assert.doesNotMatch(res.body.message, /secret/);
});
module.exports = { context };

test('workspace refuses a partial-size sentinel and oversized serialized history instead of truncating', async () => {
  const c = context();
  const tooMany = createCheckInService({ repository: { listAuthorized: async () => ({ self: { id: c.employeeId, name: c.employeeName },
    contexts: Array(2001).fill(c) }), withWriteContext() {} } });
  await assert.rejects(tooMany.list({ id: id(6) }), { code: 'SIZE_LIMIT' });
  const k = c.keyResults[0];
  k.history = Array.from({ length: 700 }, (_, i) => record(c, k, i + 1, 1, 'pending', {
    comment: 'x'.repeat(2000), evidenceLinks: Array.from({ length: 5 }, (_, n) => 'https://example.test/' + n + 'x'.repeat(1950)) }));
  const f = setup(c);
  await assert.rejects(f.service.list({ id: id(6) }), { code: 'SIZE_LIMIT' });
});
test('an unknown commit outcome is returned once without replaying a callback', async () => {
  let calls = 0;
  const repository = createCheckInRepository({ loadAuthorizedContext: async () => context(), loadAuthorizedWorkspace: async () => ({}),
    withAuthorizedWrite: async () => { calls++; const error = Error('Private driver details'); error.hasErrorLabel = label => label === 'UnknownTransactionCommitResult'; throw error; } });
  await assert.rejects(repository.withWriteContext({}, {}, () => {}), { code: 'UNCERTAIN_WRITE' });
  assert.equal(calls, 1);
});
