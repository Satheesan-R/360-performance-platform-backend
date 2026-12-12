'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { parseQuery, createMyGoalsService } = require('../src/modules/goals/services/my-goals.service');
const { createMyGoalsRepository } = require('../src/modules/goals/services/my-goals.repository');
const { projectMeasurements } = require('../src/modules/goals/services/key-results.policy');
const { createController } = require('../src/modules/goals/controllers/my-goals.controller');
const { registerMyGoalsRoutes } = require('../src/modules/goals/routes/my-goals.routes');
const id = n => n.toString(16).padStart(24, '0');
const actor = { id: id(1) }, employeeId = id(2), organizationId = id(3);
const plan = { id: id(4), title: 'Delivery', organizationId, status: 'active' };
const key = { id: id(20), title: 'APIs', type: 'increase', baseline: 0, target: 10, unit: 'APIs', evidenceRequired: true,
  reportedActual: null, verifiedActual: 9, reportedProgress: 0, verifiedProgress: 90, evidenceLinks: ['PRIVATE'] };
const goal = { id: id(5), title: 'Outcome', description: '', ownerId: employeeId, organizationId, planId: plan.id,
  scope: 'individual', status: 'draft', approval: 'not_submitted', parentId: null, standaloneReason: 'PRIVATE-REASON',
  reportedProgress: 0, verifiedProgress: 70, aggregationMode: 'own_key_results', keyResults: [key], canViewDetails: true };
const query = parseQuery({});
function context(patch = {}) {
  return { allowed: true, complete: true, employeeId, employeeName: 'Safe Employee', organizationId, plans: [plan],
    goals: [goal], query, total: 1, summary: { total: 1, active: 0, completed: 0, pendingApproval: 0 }, canPropose: true, ...patch };
}
const service = patch => createMyGoalsService({ loadOwnedContext: async () => context(patch) });
test('query defaults and exact production bounds match the personal contract', () => {
  assert.deepEqual(query, { search: '', planId: '', status: 'all', page: 1, limit: 6 });
  assert.equal(parseQuery({ page: '10000', limit: '50', search: '  .*  ', planId: plan.id.toUpperCase() }).search, '.*');
  for (const status of ['all', 'draft', 'active', 'completed', 'cancelled']) assert.equal(parseQuery({ status }).status, status);
});
for (const [name, value] of Object.entries({ ownerId: employeeId, employeeId, organizationId, role: 'admin', scope: 'individual', approval: 'pending' })) {
  test('reject client identity or unsupported filter: ' + name, () => assert.throws(() => parseQuery({ [name]: value }), { statusCode: 400, code: 'INVALID_QUERY' }));
}
test('reject repeated, malformed, oversized and out-of-range filters', () => {
  for (const raw of [null, [], { search: ['a'] }, { search: 'x'.repeat(161) }, { planId: 'all' }, { planId: {} }, { status: 'deleted' },
    { page: '0' }, { page: '10001' }, { page: '1.2' }, { page: 1 }, { page: '-1' }, { page: '1e2' }, { limit: '0' }, { limit: '51' }]) {
    assert.throws(() => parseQuery(raw), { statusCode: 400 });
  }
});
test('personal DTO strips internal fields and forces unsupported verification to null', async () => {
  const data = await service().list(actor, {});
  assert.equal(data.self.id, employeeId); assert.notEqual(data.self.id, actor.id);
  assert.equal(data.goals[0].ownerId, employeeId); assert.equal(data.goals[0].reportedProgress, 0);
  assert.equal(data.goals[0].verifiedProgress, null); assert.equal(data.goals[0].keyResults[0].verifiedActual, null);
  assert.equal(data.goals[0].keyResults[0].verifiedProgress, null);
  assert.equal(JSON.stringify(data).includes('PRIVATE'), false); assert.equal('organizationId' in data.goals[0], false);
  assert.equal('canEdit' in data.goals[0].keyResults[0], false); assert.deepEqual(data.plans, [{ id: plan.id, title: plan.title }]);
});
test('all four scopes support accountable personal ownership without a role-based scope restriction', async () => {
  for (const scope of ['organization', 'department', 'team', 'individual']) {
    const data = await service({ goals: [{ ...goal, scope }] }).list(actor, {});
    assert.equal(data.goals[0].scope, scope);
  }
});
test('unresolved authentication and denied trusted identity fail closed', async () => {
  for (const auth of [null, {}, { id: 'bad' }, { ...actor, purpose: 'activation' }]) await assert.rejects(service().list(auth, {}), { statusCode: 401 });
  for (const patch of [{ allowed: false }, { employeeId: null }, { organizationId: '' }, { employeeName: '' }]) {
    await assert.rejects(service(patch).list(actor, {}), { statusCode: 403 });
  }
});
for (const [name, patch] of [
  ['different accountable owner', { ownerId: actor.id }], ['foreign organization', { organizationId: id(99) }],
  ['foreign Plan', { planId: id(99) }], ['unknown scope', { scope: 'constructor' }], ['unknown lifecycle', { status: 'deleted' }],
  ['malformed parent', { parentId: {} }], ['empty title', { title: '' }],
]) test('reject invalid normalized Goal: ' + name, async () => {
  await assert.rejects(service({ goals: [{ ...goal, ...patch }] }).list(actor, {}), { statusCode: 500, code: 'INVALID_GOAL_DATA' });
});
test('authorized broader parent is projected, all invalid or hidden relationships remain unavailable', async () => {
  const parent = { id: id(30), title: 'Allowed Parent', scope: 'team', planId: plan.id, organizationId, private: 'PRIVATE' };
  const result = await service({ goals: [{ ...goal, parentId: parent.id, authorizedParent: parent }] }).list(actor, {});
  assert.deepEqual(result.goals[0].parent, { id: parent.id, title: parent.title }); assert.equal(result.goals[0].alignment, 'aligned');
  for (const patch of [null, { ...parent, scope: 'individual' }, { ...parent, planId: id(99) }, { ...parent, organizationId: id(99) }, { ...parent, id: goal.id }]) {
    const data = await service({ goals: [{ ...goal, parentId: parent.id, authorizedParent: patch }] }).list(actor, {});
    assert.equal(data.goals[0].parent, null); assert.equal(data.goals[0].alignment, 'unavailable');
    assert.equal(JSON.stringify(data).includes(parent.id), false);
  }
});
test('root, justified standalone and missing justification stay distinct', async () => {
  for (const [scope, reason, alignment] of [['organization', undefined, 'root'], ['individual', 'Reason', 'standalone'], ['team', '', 'unavailable']]) {
    const data = await service({ goals: [{ ...goal, scope, standaloneReason: reason }] }).list(actor, {});
    assert.equal(data.goals[0].alignment, alignment);
  }
});
test('unknown KR summary differs from confirmed empty; malformed or duplicate KRs fail closed', async () => {
  for (const keyResults of [null, []]) assert.deepEqual((await service({ goals: [{ ...goal, keyResults }] }).list(actor, {})).goals[0].keyResults, keyResults);
  for (const keyResults of [undefined, [key, key], [{ ...key, evidenceRequired: undefined }], [{ ...key, target: 0 }]]) {
    await assert.rejects(service({ goals: [{ ...goal, keyResults }] }).list(actor, {}), { code: 'INVALID_GOAL_DATA' });
  }
});
test('unknown pending approval remains null; confirmed zero remains zero', async () => {
  const data = await service({ goals: [{ ...goal, approval: null, reportedProgress: null }], summary: { total: 1, active: 0, completed: 0, pendingApproval: null } }).list(actor, {});
  assert.equal(data.summary.pendingApproval, null); assert.equal(data.goals[0].reportedProgress, null);
  assert.equal((await service().list(actor, {})).summary.pendingApproval, 0);
});
test('summary covers full population independent of selected page and production datasets over 2000 Goals', async () => {
  const data = await service({ total: 1, summary: { total: 3000, active: 2000, completed: 500, pendingApproval: 200 } }).list(actor, {});
  assert.equal(data.summary.total, 3000); assert.equal(data.pagination.total, 1); assert.equal(data.goals.length, 1);
});
test('out-of-range pages preserve counts and return no rows', async () => {
  const raw = { page: '9999' }, q = parseQuery(raw);
  const data = await service({ query: q, goals: [] }).list(actor, raw);
  assert.equal(data.goals.length, 0); assert.equal(data.summary.total, 1); assert.equal(data.pagination.total, 1);
});
test('partial, stale or duplicate page results never produce success', async () => {
  for (const patch of [{ complete: false }, { query: { ...query, page: 2 } }, { goals: [] }]) {
    await assert.rejects(service(patch).list(actor, {}), { statusCode: 409 });
  }
  await assert.rejects(service({ goals: [goal, goal], total: 2, summary: { total: 2, active: 0, completed: 0, pendingApproval: 0 } }).list(actor, {}), { code: 'INVALID_GOAL_DATA' });
});
test('invalid counts, duplicate Plans and foreign Plan metadata are rejected', async () => {
  for (const patch of [{ total: 2 }, { summary: { total: 1, active: 1, completed: 1, pendingApproval: 0 } },
    { summary: { total: 1, active: 0, completed: 0, pendingApproval: -1 } }, { plans: [plan, plan] },
    { plans: [{ ...plan, organizationId: id(99) }] }]) await assert.rejects(service(patch).list(actor, {}), { statusCode: 500 });
});
test('proposal capability is granted only by a true trusted decision', async () => {
  for (const canPropose of [false, null, undefined, 'true']) assert.equal((await service({ canPropose }).list(actor, {})).access.proposeGoal, false);
});
const rawGoal = { _id: goal.id, organizationId, ownerEmployeeId: employeeId, planId: plan.id };
function repositoryFixture(patch = {}, resultPatch = {}) {
  let stages, usedSession, mapped = 0;
  const session = { trusted: true }, calls = [];
  const trustedActor = { user: { status: 'active' }, employee: { _id: employeeId, organizationId }, organizationId, admin: true };
  const adapters = {
    Goal: { aggregate(value) { stages = value; return { collation() { return this; }, session(value) { usedSession = value; return this; },
      async exec() { return [{ goals: [rawGoal], summary: [{ total: 1, active: 0, completed: 0, pending: 0, unknownApproval: 0, invalid: 0 }], total: [{ count: 1 }], ...resultPatch }]; } }; } },
    loadPersonalContext: async (auth, value) => { calls.push(value); return context({ actor: trustedActor }); },
    ownedAccessFilter: async (auth, ctx, value) => { calls.push(value); return { permitted: true }; },
    mapAuthorizedGoals: async (docs, auth, ctx, value) => { mapped++; calls.push(value); return [goal]; },
    withReadContext: fn => fn(session), ...patch,
  };
  return { adapters, repository: createMyGoalsRepository(adapters), inspect: () => ({ stages, session, usedSession, mapped, calls }) };
}
test('repository scopes owner/org/Plans and visibility before database counts, filtering and pagination', async () => {
  const f = repositoryFixture(); const data = await f.repository.loadOwnedContext(actor, query), state = f.inspect();
  assert.equal(data.complete, true); assert.equal(state.usedSession, state.session); assert.ok(state.calls.every(value => value === state.session));
  const mandatory = state.stages[0].$match.$and[0];
  assert.equal(String(mandatory.ownerEmployeeId), employeeId); assert.equal(String(mandatory.organizationId), organizationId);
  assert.deepEqual(mandatory.planId.$in.map(String), [plan.id]);
  const facet = state.stages.at(-1).$facet;
  assert.equal(facet.goals[3].$limit, 6); assert.equal(facet.summary[0].$group.total.$sum, 1);
  assert.equal(state.stages.some(stage => stage.$limit === 2001), false);
});
test('search is escaped as literal text in the database predicate', async () => {
  const f = repositoryFixture(); await f.repository.loadOwnedContext(actor, { ...query, search: '.*[x]' });
  const match = f.inspect().stages.at(-1).$facet.goals[0].$match;
  assert.equal(new RegExp(match.title.$regex).test('.*[x]'), true); assert.equal(new RegExp(match.title.$regex).test('anything x'), false);
});
test('every trusted adapter and an actual read session are mandatory', async () => {
  const { adapters } = repositoryFixture();
  for (const name of ['loadPersonalContext', 'ownedAccessFilter', 'mapAuthorizedGoals', 'withReadContext']) {
    assert.throws(() => createMyGoalsRepository({ ...adapters, [name]: null }), TypeError);
  }
  await assert.rejects(repositoryFixture({ withReadContext: fn => fn(null) }).repository.loadOwnedContext(actor, query), { statusCode: 503 });
});
test('denied scope, missing Plan and empty access predicates stop before Goal retrieval', async () => {
  for (const predicate of [null, {}, []]) {
    const f = repositoryFixture({ ownedAccessFilter: async () => predicate });
    await assert.rejects(f.repository.loadOwnedContext(actor, query), { statusCode: 403 }); assert.equal(f.inspect().stages, undefined);
  }
  const f = repositoryFixture();
  await assert.rejects(f.repository.loadOwnedContext(actor, { ...query, planId: id(99) }), { statusCode: 404 });
  assert.equal(f.inspect().stages, undefined);
});
test('raw owner/org mismatches cannot be concealed by a mapper that rewrites identity', async () => {
  for (const patch of [{ ownerEmployeeId: actor.id }, { organizationId: id(99) }, { planId: id(99) }]) {
    const f = repositoryFixture({}, { goals: [{ ...rawGoal, ...patch }] });
    await assert.rejects(f.repository.loadOwnedContext(actor, query), { code: 'INVALID_GOAL_DATA' }); assert.equal(f.inspect().mapped, 0);
  }
});
test('mapper must preserve one-to-one row IDs, ownership, organization and Plan', async () => {
  for (const goals of [[], [goal, goal], [{ ...goal, ownerId: actor.id }], [{ ...goal, organizationId: id(99) }], [{ ...goal, id: id(99) }]]) {
    const f = repositoryFixture({ mapAuthorizedGoals: async () => goals });
    await assert.rejects(f.repository.loadOwnedContext(actor, query), { code: 'INVALID_GOAL_DATA' });
  }
});
test('shared Stage 06 measurement projection preserves baseline versus measured actual', () => {
  const raw = { _id: id(5), organizationId, planId: plan.id, status: 'draft', creationMode: 'propose',
    createdByEmployeeId: employeeId, version: 2, aggregationMode: 'own_key_results', approval: 'not_submitted' };
  const stored = { _id: key.id, organizationId, planId: plan.id, goalId: raw._id, title: key.title, type: key.type,
    startValue: 0, targetValue: 10, unit: 'APIs', evidenceRequired: true, currentValue: 0, checkInCount: 0 };
  const first = projectMeasurements(raw, { keyResults: [stored], history: [], historyKnown: true });
  assert.equal(first.reportedProgress, 0); assert.equal(first.keyResults[0].reportedActual, null);
  const measured = projectMeasurements(raw, { keyResults: [{ ...stored, currentValue: 4, checkInCount: 1 }], historyKnown: true,
    history: [{ _id: { keyResultId: stored._id, goalId: raw._id, organizationId, planId: plan.id }, count: 1 }] });
  assert.equal(measured.reportedProgress, 40); assert.equal(measured.keyResults[0].reportedActual, 4);
  assert.equal(measured.keyResults[0].verifiedActual, null); assert.equal(measured.keyResults[0].verifiedProgress, null);
});
test('controller preserves private caching, envelope and safe errors; route is a single authenticated GET', async () => {
  const authenticate = () => {}; let route, code, body, cache;
  const controller = createController(service(), () => actor);
  registerMyGoalsRoutes({ get(...args) { route = args; } }, { authenticate, controller });
  assert.deepEqual(route, ['/my-goals', authenticate, controller.list]);
  const res = { set(name, value) { cache = [name, value]; return this; }, status(value) { code = value; return this; }, json(value) { body = value; } };
  await controller.list({ query: {} }, res, error => { throw error; }); assert.equal(code, 200); assert.equal(body.success, true);
  assert.deepEqual(cache, ['Cache-Control', 'private, no-store']);
  await controller.list({ query: { employeeId } }, res, error => { throw error; }); assert.equal(code, 400); assert.equal(body.code, 'INVALID_QUERY');
  const error = new Error('PRIVATE DATABASE FAILURE'); let forwarded;
  await createController({ list: async () => { throw error; } }, () => actor).list({ query: {} }, res, value => { forwarded = value; });
  assert.equal(forwarded, error);
});
