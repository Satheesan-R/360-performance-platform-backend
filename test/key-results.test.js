require('node:test').beforeEach(t => require('./fixtures/history-test-context').mockHistory(t));
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { parseWrite, supportedGoal } = require('../src/modules/goals/services/key-result.validation');
const { detailContext } = require('../src/modules/goals/services/key-results.policy');
const { createKeyResultsService, project } = require('../src/modules/goals/services/key-results.service');
const { createKeyResultsRepository } = require('../src/modules/goals/services/key-results.repository');
const { createController } = require('../src/modules/goals/controllers/key-results.controller');
const { registerKeyResultRoutes } = require('../src/modules/goals/routes/key-results.routes');
const id = n => n.toString(16).padStart(24, '0');
const org = id(1), plan = id(2), goal = id(3), kr = id(4), employee = id(5), user = id(6), other = id(7);
const input = { title: 'Deliver APIs', type: 'increase', baseline: 0, target: 10, unit: 'APIs', evidenceRequired: false, expectedVersion: 1 };
function snapshot() {
  return { organization: { _id: org, status: 'active' }, userId: user,
    User: [{ _id: user, employee, role: 'employee', status: 'active' }],
    Employee: [{ _id: employee, organizationId: org, user, firstName: 'Owner', lastName: 'Test' }],
    Department: [], Team: [], GoalPlan: [{ _id: plan, organizationId: org, name: 'Delivery', status: 'active' }],
    Goal: [{ _id: goal, organizationId: org, planId: plan, title: 'Goal', description: 'Outcome', level: 'individual',
      ownerEmployeeId: employee, parentGoalId: null, standaloneReason: 'Independent outcome', status: 'draft',
      approval: 'not_submitted', aggregationMode: 'own_key_results', version: 1, creationMode: 'propose', createdByEmployeeId: employee }],
    historyKnown: true, history: [], keyResults: [{ _id: kr, organizationId: org, planId: plan, goalId: goal,
      title: input.title, type: input.type, startValue: 0, targetValue: 10, currentValue: 0, unit: 'APIs', evidenceRequired: false, checkInCount: 0 }] };
}
const context = () => detailContext(snapshot(), goal);

test('complete definitions validate directions, bounds, trimming and canonical milestones', () => {
  assert.equal(parseWrite({ ...input, title: ' Outcome ' }).definition.title, 'Outcome');
  for (const definition of [{}, { type: 'decrease', baseline: 20, target: 5 }, { type: 'milestone', target: 1, unit: 'completion' },
    { baseline: -1e12, target: 1e12 }]) assert.ok(parseWrite({ ...input, ...definition }));
});
for (const [label, patch] of Object.entries({
  string: { target: '10' }, nan: { target: NaN }, infinity: { target: Infinity }, range: { baseline: -1e12 - 1 },
  equal: { target: 0 }, direction: { type: 'decrease' }, milestone: { type: 'milestone', unit: 'APIs', target: 1 },
  unit: { unit: '' }, title: { title: 'x'.repeat(161) }, evidence: { evidenceRequired: 'false' }, noEvidence: { evidenceRequired: undefined },
  version: { expectedVersion: 0 }, fractionalVersion: { expectedVersion: 1.5 }, actual: { reportedActual: 5 }, state: { status: 'active' }, tenant: { organizationId: org },
})) test('reject invalid definition: ' + label, () => assert.throws(() => parseWrite({ ...input, ...patch }), { statusCode: 400 }));
test('new baseline is not an actual; canonical detail contains no internal/private fields', () => {
  const c = context(), row = project(c);
  assert.equal(row.keyResults[0].reportedActual, null); assert.equal(row.keyResults[0].reportedProgress, 0);
  assert.equal(row.verifiedProgress, null); assert.equal(row.access.addKR, true); assert.equal(row.keyResults[0].canEdit, true);
  for (const key of ['organizationId', 'actorUserId', 'dependencies', 'createdBy']) assert.equal(key in row, false);
  assert.equal('definitionValid' in row.keyResults[0], false);
});
for (const [label, patch] of Object.entries({
  pending: { approval: 'pending' }, approved: { approval: 'approved' }, active: { status: 'active' }, completed: { status: 'completed' },
  cancelled: { status: 'cancelled' }, version: { version: Number.MAX_SAFE_INTEGER }, legacy: { creationMode: undefined }, aggregation: { aggregationMode: undefined },
})) test('read-only Goal: ' + label, () => {
  const s = snapshot(); Object.assign(s.Goal[0], patch); assert.equal(project(detailContext(s, goal)).access.addKR, false);
});
for (const state of ['closed', 'archived']) test('read-only Plan: ' + state, () => {
  const s = snapshot(); s.GoalPlan[0].status = state; assert.equal(project(detailContext(s, goal)).access.addKR, false);
});
for (const state of ['not_submitted', 'changes_requested', 'rejected']) test('eligible draft approval: ' + state, () => {
  const s = snapshot(); s.Goal[0].approval = state; assert.equal(project(detailContext(s, goal)).access.addKR, true);
});
test('all historical records lock every field even if cached count is zero', () => {
  const s = snapshot(); s.history = [{ _id: { goalId: goal, keyResultId: kr, organizationId: org, planId: plan }, count: 2 }];
  const row = project(detailContext(s, goal)); assert.equal(row.keyResults[0].hasCheckIns, true); assert.equal(row.access.addKR, false); assert.equal(row.keyResults[0].canEdit, false);
});
test('unknown history, stale counters, orphan history, missing evidence and malformed associations lock all definitions', () => {
  for (const change of [
    s => { s.historyKnown = false; }, s => { s.keyResults[0].checkInCount = 2; }, s => { s.keyResults[0].currentValue = 5; },
    s => { delete s.keyResults[0].evidenceRequired; }, s => { s.keyResults[0].organizationId = other; },
    s => { s.history = [{ _id: { goalId: goal, keyResultId: other, organizationId: org, planId: plan }, count: 1 }]; },
  ]) { const s = snapshot(); change(s); assert.equal(project(detailContext(s, goal)).access.addKR, false); }
});
test('inaccessible parent IDs/titles and private history never enter detail', () => {
  const s = snapshot(); s.Goal[0].parentGoalId = other; delete s.Goal[0].standaloneReason;
  const row = project(detailContext(s, goal)); assert.equal(row.parent, null); assert.equal(row.alignment, 'unavailable');
  assert.equal(JSON.stringify(row).includes(other), false);
});
test('foreign Goal and unlinked identity fail closed', () => {
  const s = snapshot(); s.Goal[0].organizationId = other; assert.throws(() => detailContext(s, goal), { statusCode: 404 });
  const invalid = snapshot(); invalid.Employee[0].organizationId = other; assert.throws(() => detailContext(invalid, goal), { statusCode: 403 });
});
test('legacy hydration does not invent evidence, approval or business version', () => {
  const KeyResult = require('../src/modules/goals/models/keyresult');
  const key = KeyResult.hydrate({ title: 'Legacy' }); assert.equal(key.evidenceRequired, undefined);
  assert.equal(supportedGoal({ approval: 'not_submitted', version: 1 }), false);
});
test('service preserves single atomic save, exact version increment and safe projection', async () => {
  let calls = 0; const c = context();
  const service = createKeyResultsService({ repository: { loadDetail: async () => c,
    withWriteContext: async (actor, query, work) => work(c, async definition => { calls++; assert.equal(definition.title, input.title); return { ...c, goal: { ...c.goal, version: 2 } }; }) } });
  assert.equal((await service.add({}, goal, input)).version, 2); assert.equal(calls, 1);
  await assert.rejects(service.edit({}, goal, other, input), { statusCode: 404 });
  await assert.rejects(service.add({}, goal, { ...input, expectedVersion: 2 }), { statusCode: 409 });
  await assert.rejects(service.get(null, goal), { statusCode: 401 }); await assert.rejects(service.get({}, 'invalid'), { statusCode: 404 });
});
test('repository refuses missing guard and a fake transaction session', async () => {
  assert.throws(() => createKeyResultsRepository({ withAuthorizedWrite: null }));
  const repository = createKeyResultsRepository({ withAuthorizedWrite: async (actor, query, work) => work(snapshot(), {}), loadAuthorizedDetail: async () => snapshot() });
  await assert.rejects(repository.withWriteContext({}, { goalId: goal }, () => {}), /real active transaction/);
});
test('routes require authentication and controller returns status/envelope/domain code', async () => {
  const routes = []; const authenticate = () => {};
  registerKeyResultRoutes({ get: (...args) => routes.push(args), post: (...args) => routes.push(args), patch: (...args) => routes.push(args) },
    { authenticate, controller: { get() {}, add() {}, edit() {} } });
  assert.equal(routes.length, 3); assert.ok(routes.every(route => route[1] === authenticate));
  let status, body; const res = { set() {}, status(value) { status = value; return this; }, json(value) { body = value; } };
  const controller = createController({ add: async (actor, id, raw) => { assert.equal(actor.id, user); return { version: raw.expectedVersion + 1 }; } }, req => req.user);
  await controller.add({ user: { id: user }, params: { goalId: goal }, body: input }, res, assert.fail);
  assert.equal(status, 201); assert.deepEqual(body, { success: true, data: { version: 2 } });
});
