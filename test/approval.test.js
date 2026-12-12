require('node:test').beforeEach(t => require('./fixtures/history-test-context').mockHistory(t));
'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createApprovalService } = require('../src/modules/goals/services/approval.service');
const { parse, readiness, workflowReady } = require('../src/modules/goals/services/approval.validation');
const { contentHash, recordMatches, capabilities } = require('../src/modules/goals/services/approval.policy');
const { createApprovalRepository } = require('../src/modules/goals/services/approval.repository');
const { createController } = require('../src/modules/goals/controllers/approval.controller');
const { registerApprovalRoutes } = require('../src/modules/goals/routes/approval.routes');
const { editable } = require('../src/modules/goals/services/key-result.validation');
const id = n => n.toString(16).padStart(24, '0');
const owner = { id: id(1) }, manager = { id: id(2) }, stranger = { id: id(3) };
function setup() {
  let serial = 100;
  const g = { id: id(10), organizationId: id(11), planId: id(12), ownerId: id(13), ownerName: 'Owner', title: 'Deliver APIs',
    description: 'Outcome', scope: 'individual', parentId: null, status: 'draft', approval: 'not_submitted', version: 2,
    approvalRevision: 0, currentSubmissionId: null, approvedVersion: null, approvedSubmissionId: null, aggregationMode: 'own_key_results' };
  const plan = { id: g.planId, title: 'Plan', status: 'active' }, submissions = [], events = [], activations = [];
  const base = { visible: true, storageReady: true, supported: true, ownerEligible: true, definitionComplete: true, alignmentValid: true,
    noHistoricalCheckIns: true, goal: g, plan, organizationId: g.organizationId, activationAuthority: true, dependencies: [],
    approver: { id: id(14), name: 'Manager', eligible: true }, snapshotAlignmentLabel: 'Standalone',
    keyResults: [{ id: id(15), title: 'Defects', type: 'decrease', baseline: 20, target: 5, unit: 'defects', evidenceRequired: true }] };
  const employees = { [owner.id]: g.ownerId, [manager.id]: id(14), [stranger.id]: id(16) };
  let listOverride = null, writes = 0;
  function context(actor) {
    const pendingSubmission = submissions.find(s => String(s._id) === g.currentSubmissionId) || null;
    const approved = submissions.find(s => String(s._id) === g.approvedSubmissionId);
    const approvedEvent = approved && events.find(e => String(e.submissionId) === String(approved._id));
    const ctx = { ...base, employeeId: employees[actor.id], actorUserId: actor.id, employeeName: 'Actor', pendingSubmission,
      pendingHasTerminalEvent: !!pendingSubmission && events.some(e => String(e.submissionId) === String(pendingSubmission._id)) };
    ctx.approvedRecordValid = !!approvedEvent && approvedEvent.status === 'approved' && recordMatches(approved, ctx)
      && approvedEvent.approvalRevision === g.approvalRevision;
    return ctx;
  }
  const repository = {
    async withWriteContext(actor, query, work) {
      return work(context(actor), async change => {
        writes++; Object.assign(g, structuredClone(change.next));
        if (change.submission) submissions.push(structuredClone(change.submission));
        if (change.event) events.push(structuredClone(change.event));
        if (change.activation) activations.push(structuredClone(change.activation));
      });
    },
    async listAuthorized(actor) {
      if (listOverride) return listOverride;
      const c = context(actor), caps = capabilities(c);
      return { self: { id: c.employeeId, name: c.employeeName }, myGoals: [{ ...g, planTitle: plan.title, planStatus: plan.status,
        canViewDetails: true, ...caps }], submissions: [] };
    },
  };
  const service = createApprovalService({ repository, newId: () => id(++serial), clock: () => new Date('2026-12-08T12:00:00Z') });
  const write = (actor, action, extra = {}, submissionId = g.currentSubmissionId) => service.mutate(actor, g.id, action,
    { expectedVersion: g.version, expectedApprovalRevision: g.approvalRevision, ...extra }, submissionId);
  return { g, plan, base, service, submissions, events, activations, context, write,
    submit: () => write(owner, 'submit'), decide: (decision = 'approve', reason = '', actor = manager) => write(actor, 'decide', { decision, reason, confirmed: true }),
    writes: () => writes, override: value => { listOverride = value; } };
}
test('submission freezes the exact definition and workflow revision without activating or changing business version', async () => {
  const f = setup(); await f.submit(); assert.equal(f.g.approval, 'pending'); assert.equal(f.g.status, 'draft');
  assert.equal(f.g.version, 2); assert.equal(f.g.approvalRevision, 1);
  f.base.keyResults[0].target = 1; f.g.title = 'Changed';
  assert.equal(f.submissions[0].snapshot.keyResults[0].target, 5); assert.equal(f.submissions[0].snapshot.title, 'Deliver APIs');
});
test('approval and activation are separate transitions with exact version, decision and audit linkage', async () => {
  const f = setup(); await f.submit(); await f.decide();
  assert.equal(f.g.status, 'draft'); assert.equal(f.g.approval, 'approved'); assert.equal(f.g.approvedVersion, 2); assert.equal(f.g.approvalRevision, 2);
  await f.write(owner, 'activate'); assert.equal(f.g.status, 'active'); assert.equal(f.g.approvalRevision, 3); assert.equal(f.g.version, 2);
  assert.equal(f.activations.length, 1); assert.equal(f.activations[0].submissionId, f.submissions[0]._id);
  await assert.rejects(f.write(owner, 'activate'), { code: 'LOCKED' });
});
for (const decision of ['request_changes', 'reject']) test(decision + ' requires a reason and preserves the original submission on revision/resubmission', async () => {
  const f = setup(); await f.submit();
  await assert.rejects(f.decide(decision), { code: 'INVALID_REASON' }); await f.decide(decision, 'Clarify the target');
  assert.equal(f.g.approval, decision === 'reject' ? 'rejected' : 'changes_requested');
  const old = structuredClone(f.submissions[0]); f.g.version++; f.base.keyResults[0].target = 4; await f.submit();
  assert.deepEqual(f.submissions[0], old); assert.equal(f.submissions.length, 2); assert.notEqual(f.submissions[0]._id, f.submissions[1]._id);
  assert.equal(f.submissions[1].version, 3); assert.equal(f.g.approvalRevision, 3);
});
test('withdrawal is terminal, preserves history and allows a new attempt even without a content change', async () => {
  const f = setup(); await f.submit(); const first = f.g.currentSubmissionId;
  await f.write(owner, 'withdraw'); assert.equal(f.events[0].status, 'withdrawn'); assert.equal(f.g.approval, 'not_submitted');
  await f.submit(); assert.notEqual(f.g.currentSubmissionId, first); assert.equal(f.g.version, 2);
  await assert.rejects(f.write(manager, 'decide', { decision: 'approve', confirmed: true }, first), { code: 'STALE_SUBMISSION' });
});
for (const actor of [owner, stranger]) test('self or incorrect assigned reviewer cannot decide: ' + actor.id, async () => {
  const f = setup(); await f.submit(); await assert.rejects(f.decide('approve', '', actor), { code: 'FORBIDDEN' });
  assert.equal(f.events.length, 0);
});
test('only the submitting accountable owner may submit or withdraw', async () => {
  const f = setup(); await assert.rejects(f.write(manager, 'submit'), { code: 'FORBIDDEN' });
  await f.submit(); await assert.rejects(f.write(manager, 'withdraw'), { code: 'FORBIDDEN' });
});
test('missing, self and stale manager eligibility blocks independent approval without HR fallback', async () => {
  for (const approver of [null, { id: id(13), eligible: true }, { id: id(14), eligible: false }]) {
    const f = setup(); f.base.approver = approver; await assert.rejects(f.submit(), { code: 'NO_APPROVER' });
  }
  const f = setup(); await f.submit(); f.base.approver = { id: id(99), eligible: true };
  await assert.rejects(f.decide(), { code: 'FORBIDDEN' }); await f.write(owner, 'withdraw');
});
test('business or workflow revision mismatch rejects before persistence', async () => {
  const f = setup();
  for (const patch of [{ expectedVersion: 1 }, { expectedApprovalRevision: 1 }]) await assert.rejects(f.write(owner, 'submit', patch), { code: 'STALE_VERSION' });
  assert.equal(f.writes(), 0);
});
test('draft Plan permits submission/decision but requires separate Plan activation', async () => {
  const f = setup(); f.plan.status = 'draft'; await f.submit(); await f.decide();
  await assert.rejects(f.write(owner, 'activate'), { code: 'NOT_APPROVED' }); f.plan.status = 'active'; await f.write(owner, 'activate');
});
for (const status of ['closed', 'archived']) test(status + ' Plan blocks workflow transitions', async () => {
  const f = setup(); f.plan.status = status; await assert.rejects(f.submit(), { code: 'LOCKED' });
});
test('approval cannot authorize a mismatched live definition even if a writer failed to increment version', async () => {
  const f = setup(); await f.submit(); f.base.keyResults[0].target = 3;
  await assert.rejects(f.decide(), { code: 'NOT_READY' }); assert.equal(f.events.length, 0);
  await f.decide('request_changes', 'Restore definition');
});
test('activation rejects forged approved flag, wrong content version or missing matching terminal event', async () => {
  const first = setup(); first.g.approval = 'approved'; first.g.approvedSubmissionId = id(50); first.g.approvedVersion = first.g.version;
  await assert.rejects(first.write(owner, 'activate'), { code: 'NOT_APPROVED' });
  const second = setup(); await second.submit(); await second.decide(); second.g.version++;
  await assert.rejects(second.write(owner, 'activate'), { code: 'LOCKED' });
});
test('history, membership, alignment and measurement completeness are fail-closed prerequisites', async () => {
  for (const [field, code] of [['noHistoricalCheckIns', 'HISTORY_LOCK'], ['ownerEligible', 'NOT_READY'],
    ['alignmentValid', 'NOT_READY'], ['definitionComplete', 'NOT_READY']]) {
    const f = setup(); f.base[field] = null; await assert.rejects(f.submit(), { code });
  }
  const f = setup(); f.base.keyResults = []; await assert.rejects(f.submit(), { code: 'INVALID_MEASUREMENTS' });
  const other = setup(); other.g.aggregationMode = 'blended'; await assert.rejects(other.submit(), { code: 'INVALID_CONFIG' });
});
test('pending pointers and approved state lock Stage 06 edits without changing legacy absent-pointer compatibility', () => {
  const c = { historyKnown: true, supported: true, goal: { version: 2, status: 'draft', approval: 'not_submitted', planStatus: 'active', aggregationMode: 'own_key_results' },
    keyResults: [{ hasCheckIns: false, definitionValid: true }] };
  assert.equal(editable(c), true);
  for (const patch of [{ currentSubmissionId: id(90) }, { approvedSubmissionId: id(90) }, { approvedVersion: 2 }, { approval: 'pending' }, { approval: 'approved' }]) {
    assert.equal(editable({ ...c, goal: { ...c.goal, ...patch } }), false);
  }
});
test('workflow metadata must be explicit and internally consistent, with safe integer revisions', () => {
  const f = setup(); assert.equal(workflowReady(f.g), true);
  for (const patch of [{ approvalRevision: undefined }, { approvalRevision: -1 }, { currentSubmissionId: id(90) },
    { approvedVersion: 0 }, { approvedSubmissionId: id(90) }, { approval: 'pending' }]) assert.equal(workflowReady({ ...f.g, ...patch }), false);
});
test('missing migration/storage and exhausted workflow revision never enable writes', async () => {
  const f = setup(); delete f.g.approvalRevision; await assert.rejects(f.write(owner, 'submit', { expectedApprovalRevision: 0 }), { code: 'LOCKED' });
  const other = setup(); other.base.storageReady = false; await assert.rejects(other.submit(), { statusCode: 503 });
  const max = setup(); max.g.approvalRevision = Number.MAX_SAFE_INTEGER; await assert.rejects(max.submit(), { code: 'LOCKED' });
});
test('strict request allowlists reject identity, snapshot, approver, state and workflow overrides', () => {
  for (const field of ['ownerId', 'actorId', 'organizationId', 'approverId', 'snapshot', 'status', 'approval', 'submissionId']) {
    assert.throws(() => parse('submit', { expectedVersion: 1, expectedApprovalRevision: 0, [field]: 'PRIVATE' }), { code: 'INVALID_INPUT' });
  }
  for (const raw of [null, [], {}, { expectedVersion: '1', expectedApprovalRevision: 0 }, { expectedVersion: 1, expectedApprovalRevision: -1 }]) assert.throws(() => parse('submit', raw));
});
test('decisions require explicit confirmation and constrained reasons', () => {
  const base = { expectedVersion: 1, expectedApprovalRevision: 0, decision: 'approve', confirmed: true };
  assert.throws(() => parse('decide', { ...base, confirmed: false }), { code: 'INVALID_DECISION' });
  for (const reason of [[], null, 'x'.repeat(1001)]) assert.throws(() => parse('decide', { ...base, reason }), { code: 'INVALID_REASON' });
  for (const decision of ['reject', 'request_changes']) assert.throws(() => parse('decide', { ...base, decision, reason: '   ' }), { code: 'INVALID_REASON' });
});
test('authentication, parameter IDs and unknown workspace filters are rejected', async () => {
  const f = setup();
  for (const actor of [null, {}, { id: 'bad' }, { ...owner, purpose: 'activation' }]) await assert.rejects(f.service.list(actor), { code: 'UNAUTHENTICATED' });
  await assert.rejects(f.service.list(owner, { employeeId: id(99) }), { code: 'INVALID_QUERY' });
  await assert.rejects(f.service.mutate(owner, 'bad', 'submit', { expectedVersion: 1, expectedApprovalRevision: 0 }), { statusCode: 404 });
});
test('workspace projection rejects wrong ownership and removes internal/private fields', async () => {
  const f = setup(); const result = await f.service.list(owner); assert.equal(result.myGoals[0].ownerId, undefined);
  assert.equal(result.myGoals[0].organizationId, undefined); assert.equal(result.self.id, id(13));
  f.override({ self: { id: id(13), name: 'Owner' }, myGoals: [{ ...f.g, ownerId: id(99) }], submissions: [] });
  await assert.rejects(f.service.list(owner), { code: 'INCONSISTENT_DATA' });
});
test('workspace caps fail instead of silently truncating complete records', async () => {
  const f = setup(); f.override({ self: { id: id(13), name: 'Owner' }, myGoals: Array(2001).fill(f.g), submissions: [] });
  await assert.rejects(f.service.list(owner), { code: 'SIZE_LIMIT' });
});
test('repository rejects an unguarded callback without an actual transaction before model writes', async () => {
  const repository = createApprovalRepository({ loadAuthorizedContext: async () => ({}), loadAuthorizedWorkspace: async () => ({}),
    withAuthorizedWrite: async (actor, query, work) => work({}, null), recordActivation: async () => {} });
  await assert.rejects(repository.withWriteContext(owner, {}, () => {}), { statusCode: 503 });
});
test('controller and routes preserve authentication, domain codes, private caching and safe server errors', async () => {
  const f = setup(), controller = createController(f.service, () => owner), auth = () => {}, routes = [];
  registerApprovalRoutes({ get(...args) { routes.push(args); }, post(...args) { routes.push(args); } }, auth, controller);
  assert.equal(routes.length, 5); assert.ok(routes.every(route => route[1] === auth)); assert.equal(routes[0][0], '/approvals');
  let status, body, cache;
  const res = { set(name, value) { cache = value; return this; }, status(value) { status = value; return this; }, json(value) { body = value; } };
  await controller.list({ query: {} }, res, error => { throw error; }); assert.equal(status, 200); assert.equal(cache, 'private, no-store');
  assert.equal(body.success, true);
  await controller.mutate('submit')({ params: { goalId: f.g.id }, body: {} }, res, error => { throw error; });
  assert.equal(status, 400); assert.equal(body.code, 'INVALID_VERSION');
});
