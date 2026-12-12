'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { projectForest, createAlignmentService, parseQuery } = require('../src/modules/goals/services/alignment.service');
const { createAlignmentRepository, createTrustedAdapters, withReadContext } = require('../src/modules/goals/services/alignment.repository');
const { createController } = require('../src/modules/goals/controllers/alignment.controller');
const { registerAlignmentRoutes } = require('../src/modules/goals/routes/alignment.routes');
const id = n => n.toString(16).padStart(24, '0');
const plan = { id: id(100), title: 'Plan', status: 'active', organizationId: id(101) };
const actor = { id: id(102) };
const g = (n, scope, parent = null, extra = {}) => ({ id: id(n), title: String(n), scope,
  parentId: parent === null ? null : id(parent), planId: plan.id, organizationId: plan.organizationId, status: 'active', ...extra });
const rows = [g(1, 'organization'), g(2, 'department', 1), g(3, 'team', 2), g(4, 'individual', 3),
  g(5, 'individual', 1), g(6, 'individual', null, { standaloneReason: 'Independent work' }), g(7, 'individual', 999)];
const project = records => projectForest(records, plan, plan.organizationId);
const fixture = (patch = {}) => ({ allowed: true, organizationId: plan.organizationId, plans: [plan], planId: plan.id, complete: true, goals: rows, ...patch });
const service = (patch = {}) => createAlignmentService({ async loadAuthorizedAlignment() { return fixture(patch); } });
test('recursive traversal preserves four scopes, direct edges, skipped levels and multiple roots', () => {
  const result = project([...rows].reverse());
  assert.deepEqual(result.map(row => row.id), rows.map(row => row.id));
  assert.equal(result[4].parentId, id(1)); assert.equal(result[3].parentId, id(3));
});
test('standalone and unavailable parent are distinct without exposing the raw parent or reason', () => {
  const result = project(rows); assert.equal(result[5].alignment, 'standalone');
  assert.equal(result[6].alignment, 'unavailable'); assert.equal(result[6].parentId, null);
  assert.equal(JSON.stringify(result).includes(id(999)), false); assert.equal(JSON.stringify(result).includes('Independent work'), false);
});
test('cycles, self references, organization parents and lower roots without reason detach safely', () => {
  for (const records of [[g(1, 'team', 2), g(2, 'team', 1)], [g(1, 'individual', 1)],
    [g(1, 'organization', 999)], [g(1, 'individual')], [g(1, 'individual', null, { standaloneReason: '  ' })],
    [g(1, 'individual'), g(2, 'department', 1)]]) {
    assert.ok(project(records).every(row => row.parentId === null && row.alignment === 'invalid'));
  }
});
test('detached invalid parents can still retain structurally valid visible descendants', () => {
  const result = project([g(1, 'team', 999), g(2, 'individual', 1)]);
  assert.equal(result[0].alignment, 'unavailable'); assert.equal(result[1].parentId, id(1));
});
for (const [name, records] of [
  ['duplicate IDs', [rows[0], rows[0]]], ['wrong Plan', [g(1, 'organization', null, { planId: id(999) })]],
  ['wrong organization', [g(1, 'organization', null, { organizationId: id(999) })]],
  ['unknown scope', [g(1, 'constructor')]], ['missing title', [g(1, 'organization', null, { title: '' })]],
  ['malformed parent', [g(1, 'team', null, { parentId: {} })]],
  ['unknown status', [g(1, 'organization', null, { status: 'deleted' })]],
]) test('reject malformed trusted dataset: ' + name, () => assert.throws(() => project(records), { statusCode: 500, code: 'INVALID_HIERARCHY' }));
test('progress preserves explicit zero and unavailable values without legacy remapping or verification', () => {
  const [zero, legacy, bad] = project([g(1, 'organization', null, { reportedProgress: 0, verifiedProgress: 80, progress: 90, private: 'SECRET' }),
    g(2, 'organization', null, { progress: 75 }), g(3, 'organization', null, { reportedProgress: Infinity })]);
  assert.equal(zero.reportedProgress, 0); assert.equal(zero.verifiedProgress, null);
  assert.equal(legacy.reportedProgress, null); assert.equal(bad.reportedProgress, null); assert.equal('private' in zero, false);
});
test('recognized aggregation and approval are read-only safe values', () => {
  for (const aggregationMode of ['own_key_results', 'children_only', 'blended']) {
    const [row] = project([g(1, 'organization', null, { aggregationMode, approval: 'approved' })]);
    assert.equal(row.aggregationMode, aggregationMode); assert.equal(row.approval, 'approved');
  }
  const [row] = project([g(1, 'organization', null, { aggregationMode: 'custom', approval: 'legacy' })]);
  assert.equal(row.aggregationMode, null); assert.equal(row.approval, null);
});
test('historical closed/cancelled/completed records do not require current unit membership', () => {
  const result = projectForest([g(1, 'organization', null, { status: 'cancelled' }), g(2, 'individual', 1, { status: 'completed' })],
    { ...plan, status: 'closed' }, plan.organizationId);
  assert.equal(result[1].alignment, 'aligned');
});
test('binary title/ID order is deterministic independent of input order', () => {
  const values = [g(4, 'organization', null, { title: 'same' }), g(3, 'organization', null, { title: 'same' }),
    g(2, 'organization', null, { title: 'a' }), g(1, 'organization', null, { title: 'Z' })];
  assert.deepEqual(project(values).map(row => row.id), [1, 2, 3, 4].map(id));
});
test('2000 records succeed and 2001 fail without a partial response', () => {
  const values = Array.from({ length: 2000 }, (_, i) => g(i + 1, 'organization'));
  assert.equal(project(values).length, 2000);
  assert.throws(() => project([...values, g(2001, 'organization')]), { statusCode: 409, code: 'HIERARCHY_LIMIT' });
});
test('query accepts only one optional actual ObjectId', () => {
  assert.equal(parseQuery({ planId: plan.id.toUpperCase() }), plan.id);
  for (const query of [{ planId: '' }, { planId: 'bad' }, { planId: [plan.id] }, { planId: { $ne: null } }, { ownerId: id(1) }, []]) {
    assert.throws(() => parseQuery(query), { statusCode: 400 });
  }
});
test('authentication and authorization fail before projecting a dataset', async () => {
  await assert.rejects(service().get({}, {}), { statusCode: 401 });
  await assert.rejects(service().get({ ...actor, purpose: 'activation' }, {}), { statusCode: 401 });
  await assert.rejects(service({ allowed: false }).get(actor, {}), { statusCode: 403 });
});
test('unavailable Plan is generic and incomplete or mismatched contexts fail closed', async () => {
  await assert.rejects(service().get(actor, { planId: id(999) }), { statusCode: 404 });
  for (const patch of [{ complete: false }, { planId: id(999) }, { goals: null }]) {
    await assert.rejects(service(patch).get(actor, {}), { statusCode: 409, code: 'INCOMPLETE_HIERARCHY' });
  }
});
test('empty scope, empty selected Plan and safe Plan DTO', async () => {
  assert.deepEqual(await service({ plans: [], planId: null, goals: [] }).get(actor, {}), { planId: null, plans: [], goals: [] });
  const result = await service({ goals: [] }).get(actor, {});
  assert.equal(result.planId, plan.id); assert.deepEqual(result.goals, []);
  assert.deepEqual(Object.keys(result.plans[0]), ['id', 'title', 'status']);
});
test('malformed and duplicate Plan adapter records fail closed', async () => {
  for (const plans of [[plan, plan], [{ ...plan, organizationId: id(999) }], [{ ...plan, status: 'deleted' }]]) {
    await assert.rejects(service({ plans }).get(actor, {}), { code: 'INVALID_HIERARCHY' });
  }
});

function repositoryFixture(patch = {}, records = rows) {
  let pipeline, appliedSession;
  const session = { trusted: true };
  const adapters = {
    Goal: { aggregate(stages) { pipeline = stages; return { session(value) { appliedSession = value; return this; }, async exec() { return records; } }; } },
    Employee: { collection: { name: 'employees' } },
    loadAuthorizedPlans: async () => ({ ...fixture(), actor: {
      user: { status: 'active' }, organizationId: plan.organizationId,
      employee: { _id: actor.id, organizationId: plan.organizationId }, admin: true,
    } }),
    authorizedGoalFilter: async () => ({ ownerEmployeeId: id(102) }),
    mapAuthorizedGoal: raw => raw,
    withReadContext: fn => fn(session), ...patch,
  };
  return { repository: createAlignmentRepository(adapters), adapters, inspect: () => ({ pipeline, appliedSession, session }) };
}
test('repository combines trusted policy with explicit organization and Plan, safe join before sentinel, same session', async () => {
  const { repository, inspect } = repositoryFixture();
  assert.equal((await repository.loadAuthorizedAlignment(actor, plan.id)).complete, true);
  const { pipeline, appliedSession, session } = inspect();
  assert.equal(String(pipeline[0].$match.$and[0].planId), plan.id);
  assert.equal(String(pipeline[0].$match.$and[0].organizationId), plan.organizationId);
  assert.deepEqual(pipeline[0].$match.$and[1], { ownerEmployeeId: id(102) });
  assert.equal(pipeline[3].$limit, 2001); assert.equal(pipeline[1].$lookup.pipeline[1].$project.firstName, 1);
  assert.equal(appliedSession, session);
});
test('repository requires every trusted adapter, never supplies allow-all policy or weak read fallback', async () => {
  const { adapters } = repositoryFixture();
  for (const key of ['loadAuthorizedPlans', 'authorizedGoalFilter', 'mapAuthorizedGoal', 'withReadContext']) {
    assert.throws(() => createAlignmentRepository({ ...adapters, [key]: null }), TypeError);
  }
  for (const filter of [null, {}, []]) {
    await assert.rejects(repositoryFixture({ authorizedGoalFilter: async () => filter }).repository.loadAuthorizedAlignment(actor, plan.id), { statusCode: 403 });
  }
  await assert.rejects(repositoryFixture({ withReadContext: fn => fn(null) }).repository.loadAuthorizedAlignment(actor, plan.id), { statusCode: 503 });
});
test('repository sentinel rejects before mapping any records', async () => {
  let mapped = 0;
  await assert.rejects(repositoryFixture({ mapAuthorizedGoal() { mapped++; } }, Array(2001).fill(rows[0]))
    .repository.loadAuthorizedAlignment(actor, plan.id), { code: 'HIERARCHY_LIMIT' });
  assert.equal(mapped, 0);
});
test('repository does not query Goals for missing or inaccessible Plan', async () => {
  const f = repositoryFixture();
  await assert.rejects(f.repository.loadAuthorizedAlignment(actor, id(999)), { statusCode: 404 });
  assert.equal(f.inspect().pipeline, undefined);
});
test('read context uses a snapshot, closes session, and preserves operation errors', async () => {
  let options, closed = 0;
  const session = { async withTransaction(fn, value) { options = value; return fn(); }, async endSession() { closed++; } };
  const connection = { startSession: async () => session };
  assert.equal(await withReadContext(async value => { assert.equal(value, session); return 42; }, connection), 42);
  assert.equal(options.readConcern.level, 'snapshot'); assert.equal(options.readPreference, 'primary'); assert.equal(closed, 1);
  const error = new Error('callback failure');
  await assert.rejects(withReadContext(async () => { throw error; }, connection), error); assert.equal(closed, 2);
});
test('unsupported transaction deployment becomes an explicit 503', async () => {
  let closed = false;
  const connection = { startSession: async () => ({
    async withTransaction() { const error = new Error('Transaction numbers are only allowed on a replica set member'); error.code = 20; throw error; },
    async endSession() { closed = true; },
  }) };
  await assert.rejects(withReadContext(async () => {}, connection), { statusCode: 503, code: 'READ_CONTEXT_UNAVAILABLE' });
  assert.equal(closed, true);
});
test('route mounts exactly one authenticated GET', () => {
  const authenticate = () => {}, get = () => {}; let args;
  registerAlignmentRoutes({ get(...value) { args = value; } }, { authenticate, controller: { get } });
  assert.deepEqual(args, ['/alignment', authenticate, get]);
});
test('controller returns documented envelope, private caching and safe domain errors', async () => {
  let status, body, cache;
  const res = { set(key, value) { cache = [key, value]; return this; }, status(value) { status = value; return this; }, json(value) { body = value; return this; } };
  await createController(service(), () => actor).get({ query: {} }, res, error => { throw error; });
  assert.equal(status, 200); assert.equal(body.success, true); assert.deepEqual(cache, ['Cache-Control', 'private, no-store']);
  await createController(service(), () => actor).get({ query: { planId: 'bad' } }, res, error => { throw error; });
  assert.equal(status, 400); assert.equal(body.code, 'INVALID_QUERY');
  const error = new Error('private DB failure'); let forwarded;
  await createController({ get: async () => { throw error; } }, () => actor).get({ query: {} }, res, value => { forwarded = value; });
  assert.equal(forwarded, error);
});

test('unavailable session creation fails closed with 503', async () => {
  await assert.rejects(withReadContext(async () => {}, { startSession: async () => { throw new Error('Sessions unavailable'); } }),
    { statusCode: 503, code: 'READ_CONTEXT_UNAVAILABLE' });
});
test('actual model mapper explicitly validates ObjectIds and only maps selected fields', () => {
  const map = createTrustedAdapters().mapAuthorizedGoal;
  const raw = { _id: id(1), organizationId: plan.organizationId, planId: plan.id, parentGoalId: id(2),
    owner: { firstName: 'Safe', lastName: 'Name', private: 'SECRET' }, title: 'Outcome', level: 'team', status: 'draft' };
  assert.equal(map(raw).ownerName, 'Safe Name'); assert.equal(map(raw).parentId, id(2)); assert.equal('private' in map(raw), false);
  for (const patch of [{ _id: 'bad' }, { planId: null }, { organizationId: {} }, { parentGoalId: 'malformed' },
    { owner: null }, { owner: { firstName: { private: 'SECRET' } } }]) {
    assert.throws(() => map({ ...raw, ...patch }), { statusCode: 500, code: 'INVALID_HIERARCHY' });
  }
});
