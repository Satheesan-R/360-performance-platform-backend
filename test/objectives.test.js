// Adapted Stage 04 reference tests. Production filtering/counting now belongs to MongoDB.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createObjectivesService, parseQuery, project } = require('../src/modules/goals/services/objectives.service');
const { createObjectivesRepository } = require('../src/modules/goals/services/objectives.repository');
const { createObjectivesController } = require('../src/modules/goals/controllers/objectives.controller');
const { registerObjectivesRead } = require('../src/modules/goals/routes/objectives.routes');
const actor = { user: { _id: 'u1' } };
// Future-state normalized fixtures exercise canonical DTO support, not actual workflow readiness.
const base = { id: 'g1', title: 'Build API', description: 'Test', planId: 'p1', scope: 'team',
  ownerName: 'Kavitha', status: 'active', approval: 'approved', reportedProgress: 55, verifiedProgress: 50,
  canViewDetails: true, secret: 'hidden' };
const rows = [base, { ...base, id: 'g2', title: 'Develop authentication', scope: 'individual', status: 'draft',
  approval: 'pending', ownerName: 'Employee A' }, { ...base, id: 'g3', title: 'Engineering requirements',
  scope: 'department', approval: null, reportedProgress: null, verifiedProgress: null },
{ ...base, id: 'g4', title: 'Training', planId: 'p2', scope: 'individual', status: 'completed', reportedProgress: 100, verifiedProgress: 100 }];
const plans = [{ id: 'p1', title: 'Banking' }];
function fixture(population = rows) {
  return { canRead: () => true, isValidId: (id) => /^p\d+$/.test(id), async listAuthorized(a, q) {
    const summary = { total: population.length, active: 0, draft: 0, completed: 0, cancelled: 0 };
    for (const row of population) summary[row.status]++;
    const matched = population.filter((r) => (q.planId === 'all' || (plans.some((p) => p.id === q.planId) && r.planId === q.planId))
      && (q.scope === 'all' || r.scope === q.scope) && (q.status === 'all' || r.status === q.status)
      && (q.approval === 'all' || (q.approval === 'unavailable' ? r.approval === null : r.approval === q.approval))
      && (r.title.toLowerCase().includes(q.search.toLowerCase()) || r.ownerName.toLowerCase().includes(q.search.toLowerCase())))
      .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    return { objectives: matched.slice((q.page - 1) * q.limit, q.page * q.limit), plans, summary, total: matched.length };
  } };
}
const repo = fixture();
const service = createObjectivesService({ repository: repo });

test('summary counts complete population despite pagination', async () => {
  const data = await service.list(actor, { limit: '1' });
  assert.equal(data.summary.total, 4);
  assert.equal(data.summary.active, 2);
  assert.equal(data.objectives.length, 1);
  assert.equal(data.pagination.total, 4);
});
test('combined filters and literal search', async () => {
  const data = await service.list(actor, { scope: 'individual', status: 'draft', approval: 'pending', search: 'employee', planId: 'p1' });
  assert.deepEqual(data.objectives.map((row) => row.id), ['g2']);
  assert.equal(data.summary.total, 4);
  assert.equal((await service.list(actor, { search: '.*' })).pagination.total, 0);
});
test('department scope and unavailable approval are canonical DTO values', async () => {
  const data = await service.list(actor, { scope: 'department', approval: 'unavailable' });
  assert.equal(data.objectives[0].scope, 'department');
  assert.equal(data.objectives[0].approval, null);
  assert.equal(data.objectives[0].verifiedProgress, null);
});
test('reported, verified, zero and unavailable progress remain distinct', async () => {
  const row = (await service.list(actor, { search: 'Build' })).objectives[0];
  assert.equal(row.reportedProgress, 55);
  assert.equal(row.verifiedProgress, 50);
  const titles = new Map();
  assert.equal(project({ ...base, reportedProgress: 0 }, titles).reportedProgress, 0);
  for (const value of [undefined, NaN, Infinity, -1, 101, '50']) {
    assert.equal(project({ ...base, reportedProgress: value }, titles).reportedProgress, null);
  }
});
test('projection excludes private fields and inaccessible Plan titles', async () => {
  const row = (await service.list(actor, { search: 'Training' })).objectives[0];
  assert.equal(row.planTitle, null);
  assert.equal('secret' in row, false);
});
test('missing authentication rejected', async () => {
  await assert.rejects(service.list(null, {}), { statusCode: 401 });
});
test('denied scope rejected before repository read', async () => {
  const denied = createObjectivesService({ repository: { ...repo, canRead: () => false,
    listAuthorized: () => assert.fail('must not query') } });
  await assert.rejects(denied.list(actor, {}), { statusCode: 403 });
});
test('malformed, unknown, repeated and object-valued filters rejected', () => {
  for (const query of [null, [], { page: '0' }, { page: '100001' }, { page: '1.1' }, { page: 1 },
    { limit: '101' }, { scope: 'bad' }, { planId: 'bad' }, { search: [] }, { search: null }, { search: 'x'.repeat(121) },
    { organizationId: 'other' }, { employeeId: 'x' }, { role: 'admin' }, { status: { $ne: 'draft' } },
    { status: ['active', 'draft'] }, { approval: 'unknown' }]) {
    assert.throws(() => parseQuery(query, repo.isValidId), { statusCode: 400 });
  }
});
test('out of range page does not change filtered total', async () => {
  const data = await service.list(actor, { page: '3', limit: '2' });
  assert.deepEqual(data.objectives, []);
  assert.equal(data.pagination.total, 4);
});
test('repository fails closed for missing, empty, foreign or malformed organization scope', async () => {
  for (const scope of [null, {}, [], { organizationId: 'bad' }, { organizationId: '000000000000000000000001' }]) {
    const repository = createObjectivesRepository({ GoalPlan: { find: () => assert.fail('must not query') },
      policy: { planReadFilter: () => scope } });
    assert.equal(repository.canRead(actor), false);
    await assert.rejects(repository.listAuthorized(actor, parseQuery({}, repo.isValidId)), { statusCode: 403 });
  }
});
test('empty authorized population returns zero counts and unavailable actions', async () => {
  const data = await createObjectivesService({ repository: fixture([]) }).list(actor, {});
  assert.equal(data.summary.total, 0);
  assert.deepEqual(data.objectives, []);
  assert.deepEqual(data.access, { createGoal: false, proposeGoal: false });
});
test('controller envelope, private caching, error forwarding and authenticated route', async () => {
  const controller = createObjectivesController({ service, resolveActor: async () => actor });
  const res = { set(key, value) { assert.equal(value, 'private, no-store'); },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await controller.list({ query: {} }, res, assert.fail);
  assert.equal(res.code, 200);
  assert.equal(res.body.success, true);
  let error;
  await controller.list({ query: { role: 'admin' } }, res, (value) => { error = value; });
  assert.equal(error.statusCode, 400);
  const auth = () => {};
  registerObjectivesRead({ get(path, middleware, handler) {
    assert.equal(path, '/objectives'); assert.equal(middleware, auth); assert.equal(handler, controller.list);
  } }, auth, controller);
});
test('inaccessible Plan filter returns empty without revealing existence', async () => {
  const data = await service.list(actor, { planId: 'p2' });
  assert.deepEqual(data.objectives, []);
  assert.equal(data.pagination.total, 0);
  assert.equal(data.summary.total, 4);
});
