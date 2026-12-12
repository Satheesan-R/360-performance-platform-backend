'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose');
process.env.JWT_SECRET = 'stage15-isolated-http-secret';
const {
  createFixture,
  seed
} = require('./reports.authorization.integration.test');
test('Stage15 real Express/JWT/MongoDB report, export, filters, privacy and snapshot consistency', {
  skip: !process.env.GOALS_REPORTS_TEST_URI
}, async t => {
  const f = await createFixture(t, 'GOALS_REPORTS_TEST_URI'),
    s = await seed(f);
  await f.readOnly();
  const {
      request,
      ok,
      db
    } = f,
    path = '/progress-reports',
    base = await f.snapshot();
  t.afterEach(async () => f.restore(base));
  const read = async (actor = s.hr, q = '') => ok(await request(actor, path + q));
  await t.test('both endpoints authenticate and only GET routes exist', async () => {
    const unauthenticated=await request(null,path); assert.equal(unauthenticated.status,401); assert.equal(unauthenticated.headers.get('cache-control'),'private, no-store');
    assert.equal((await request(null, path + '/export')).status, 401);
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await request(s.hr, path, {}, method)).status, 404);
  });
  await t.test('all four scopes, lifecycle counts, independent available counts and zero follow authoritative caches', async () => {
    const r = await read();
    assert.deepEqual([r.summary.total, r.summary.active, r.summary.completed, r.summary.draft, r.summary.cancelled], [5, 2, 1, 1, 1]);
    assert.deepEqual(r.summary.reported, {
      average: 60,
      available: 3,
      eligible: 3
    });
    assert.deepEqual(r.summary.verified, {
      average: 160 / 3,
      available: 3,
      eligible: 3
    });
    assert.equal(r.summary.completionRate, 100 / 3);
    assert.equal(r.rows.find(g => g.id === s.zero.id).reportedProgress, 0);
    assert.equal(r.rows.find(g => g.id === s.zero.id).verifiedProgress, 0);
    assert.equal(r.rows.find(g => g.id === s.draft.id).reportedProgress, 0);
    assert.deepEqual(r.scopes.map(g => g.id), ['organization', 'department', 'team', 'individual']);
    for (const dimension of [r.scopes, r.departments, r.teams]) assert.equal(dimension.reduce((n, g) => n + g.summary.total, 0), 5);
  });
  await t.test('owner, manager and peer receive only their real authorized Goal population', async () => {
    assert.equal((await read(s.owner)).summary.total, 5);
    assert.equal((await read(s.manager)).summary.total, 5);
    const peer = await read(s.peer);
    assert.deepEqual(peer.rows.map(g => g.id), [s.root.id]);
    assert.deepEqual(peer.options.departments, []);
    assert.deepEqual(peer.options.teams, []);
    assert.equal(peer.canExport, false);
  });
  await t.test('all filters are conjunctive, literal and update every section consistently', async () => {
    const q = '?scope=team&status=active&planId=' + s.plan._id + '&departmentId=' + s.department._id + '&teamId=' + s.team._id + '&search=zero';
    const r = await read(s.hr, q);
    assert.deepEqual(r.rows.map(g => g.id), [s.zero.id]);
    assert.equal(r.summary.total, 1);
    assert.equal(r.summary.reported.average, 0);
    assert.equal(r.summary.verified.average, 0);
    assert.equal(r.departments[0].summary.total, 1);
    assert.equal(r.teams[0].summary.total, 1);
    assert.equal((await read(s.hr, '?search=.*')).rows.length, 0);
    assert.equal((await read(s.hr, '?search=' + encodeURIComponent(s.owner.employee.lastName))).rows.length, 5);
    const empty = await read(s.hr, '?planId=' + s.emptyPlan._id);
    assert.equal(empty.summary.total, 0);
    assert.equal(empty.summary.completionRate, null);
    assert.equal(empty.summary.reported.average, null);
  });
  await t.test('malformed filters and client identity overrides cannot alter report scope', async () => {
    for (const q of ['ownerId=' + s.owner.employee._id, 'employeeId=' + s.owner.employee._id, 'organizationId=' + f.org._id, 'role=hr', 'scope[]=all', 'search[]=x', 'planId=bad', 'status=approved', 'scope=project', 'limit=20']) assert.equal((await request(s.hr, path + '?' + q)).status, 400, q);
    for (const id of [s.otherDepartment._id, new mongoose.Types.ObjectId()]) assert.equal((await request(s.peer, path + '?departmentId=' + id)).status, 404);
  });
  await t.test('stored organizational context survives current owner movement; restricted labels stay null', async () => {
    await db.collection('employees').updateOne({
      _id: s.owner.employee._id
    }, {
      $set: {
        departmentId: s.otherDepartment._id,
        teamId: s.otherTeam._id
      }
    });
    const hr = await read(),
      row = hr.rows.find(g => g.id === s.draft.id);
    assert.equal(row.department.id, String(s.department._id));
    assert.equal(row.team.id, String(s.team._id));
    const owner = await read(s.owner),
      historical = owner.rows.find(g => g.id === s.draft.id);
    assert.equal(historical.department, null);
    assert.equal(historical.team, null);
    assert.ok(!owner.options.departments.some(d => d.id === String(s.department._id)));
  });
  await t.test('missing historical unit IDs are not inferred from current owner or Team department', async () => {
    await db.collection('goals').updateOne({
      _id: new mongoose.Types.ObjectId(s.draft.id)
    }, {
      $unset: {
        departmentId: '',
        teamId: ''
      }
    });
    const row = (await read()).rows.find(g => g.id === s.draft.id);
    assert.equal(row.department, null);
    assert.equal(row.team, null);
  });
  await t.test('cross-organization and null-organization owners never enter rows, counts or options', async () => {
    const foreignOrg = new mongoose.Types.ObjectId(),
      foreignEmployee = new mongoose.Types.ObjectId(),
      nullEmployee = new mongoose.Types.ObjectId(),
      user = new mongoose.Types.ObjectId(),
      foreignPlan = new mongoose.Types.ObjectId();
    await db.collection('employees').insertMany([{
      _id: foreignEmployee,
      employeeNumber: 'FOREIGN-TEST',
      workEmail: 'foreign@example.test',
      organizationId: foreignOrg,
      firstName: 'PRIVATE',
      lastName: 'FOREIGN'
    }, {
      _id: nullEmployee,
      employeeNumber: 'NULL-TEST',
      workEmail: 'null@example.test',
      organizationId: null,
      firstName: 'PRIVATE',
      lastName: 'LEGACY'
    }]);
    await db.collection('goalPlans').insertOne({
      _id: foreignPlan,
      organizationId: foreignOrg,
      name: 'PRIVATE FOREIGN PLAN',
      status: 'active'
    });
    const row = {
      organizationId: f.org._id,
      planId: s.plan._id,
      title: 'PRIVATE FOREIGN GOAL',
      level: 'organization',
      status: 'active',
      createdBy: user
    };
    await db.collection('goals').insertMany([{
      ...row,
      _id: new mongoose.Types.ObjectId(),
      ownerEmployeeId: foreignEmployee
    }, {
      ...row,
      _id: new mongoose.Types.ObjectId(),
      ownerEmployeeId: nullEmployee
    }, {
      ...row,
      _id: new mongoose.Types.ObjectId(),
      organizationId: foreignOrg,
      planId: foreignPlan,
      ownerEmployeeId: foreignEmployee
    }]);
    const r = await read();
    assert.equal(r.summary.total, 5);
    assert.ok(!JSON.stringify(r).includes('PRIVATE'));
    assert.equal((await request(s.hr, path + '?planId=' + foreignPlan)).status, 404);
  });
  await t.test('identity mapping and company status fail closed without trusting the JWT role', async () => {
    await db.collection('employees').updateOne({
      _id: s.hr.employee._id
    }, {
      $set: {
        user: new mongoose.Types.ObjectId()
      }
    });
    assert.equal((await request(s.hr, path)).status, 403);
    await f.restore(base);
    await db.collection('employees').updateOne({
      _id: s.hr.employee._id
    }, {
      $set: {
        organizationId: null
      }
    });
    assert.equal((await request(s.hr, path)).status, 403);
    await f.restore(base);
    await db.collection('organizations').updateOne({
      _id: f.org._id
    }, {
      $set: {
        status: 'inactive'
      }
    });
    assert.equal((await request(s.hr, path)).status, 403);
  });
  await t.test('stale/missing projection channels remain unavailable without repair; completeness is not inferred', async () => {
    const goal = new mongoose.Types.ObjectId(s.root.id);
    await db.collection('goals').updateOne({
      _id: goal
    }, {
      $set: {
        reportedProgress: 99
      },
      $unset: {
        verificationIncomplete: ''
      }
    });
    const row = (await read()).rows.find(g => g.id === s.root.id);
    assert.equal(row.reportedProgress, null);
    assert.equal(row.verifiedProgress, 60);
    assert.equal(row.verificationIncomplete, null);
    const stats = (await read()).summary;
    assert.equal(stats.reported.available, 2);
    assert.equal(stats.verified.available, 3);
    assert.equal((await db.collection('goals').findOne({
      _id: goal
    })).reportedProgress, 99);
    await db.collection('goals').updateOne({
      _id: goal
    }, {
      $set: {
        verifiedProgress: 99
      }
    });
    assert.equal((await read()).rows.find(g => g.id === s.root.id).verifiedProgress, null);
  });
  await t.test('100 percent active is not completed; legacy completed lifecycle does not fabricate verification', async () => {
    await db.collection('goals').updateOne({
      _id: new mongoose.Types.ObjectId(s.root.id)
    }, {
      $set: {
        reportedProgress: 100,
        verifiedProgress: 100
      }
    });
    assert.equal((await read()).summary.completed, 1);
    await db.collection('goals').insertOne({
      _id: new mongoose.Types.ObjectId(),
      organizationId: f.org._id,
      planId: s.plan._id,
      title: 'Legacy completed',
      level: 'individual',
      status: 'completed',
      ownerEmployeeId: s.owner.employee._id,
      createdBy: s.hr.user._id
    });
    const r = await read(),
      legacy = r.rows.find(g => g.title === 'Legacy completed');
    assert.equal(r.summary.completed, 2);
    assert.equal(legacy.verifiedProgress, null);
    assert.equal(legacy.verificationIncomplete, null);
  });
  await t.test('export reauthorizes independently after displayed report and honors revocation', async () => {
    assert.equal((await read()).canExport, true);
    assert.equal((await request(s.hr, path + '/export')).status, 200);
    await db.collection('users').updateOne({
      _id: s.hr.user._id
    }, {
      $set: {
        role: 'employee'
      }
    });
    assert.equal((await read()).canExport, false);
    assert.equal((await request(s.hr, path + '/export')).status, 403);
    for (const a of [s.owner, s.manager, s.peer]) assert.equal((await request(a, path + '/export')).status, 403);
    await db.collection('users').updateOne({
      _id: s.admin.user._id
    }, {
      $set: {
        status: 'disabled'
      }
    });
    assert.equal((await request(s.admin, path + '/export')).status, 401);
  });
  await t.test('CSV is UTF8/BOM, formula safe, private, all matching rows and has fresh timestamps even when empty', async () => {
    const displayed = await read(),
      r = await request(s.hr, path + '/export?status=active');
    assert.equal(r.status, 200);
    assert.equal(r.bytes.subarray(0, 3).toString('hex'), 'efbbbf');
    assert.match(r.text, /"'=SUM\(A1\)"/);
    assert.equal(r.text.split('\r\n').length, 4);
    assert.ok(!r.text.includes('PRIVATE'));
    assert.ok(!r.text.includes(String(s.owner.user._id)));
    assert.ok(!r.text.includes(s.root.id));
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('content-disposition'), 'attachment; filename="goal-progress-report.csv"');
    assert.match(r.headers.get('content-type'), /^text\/csv; charset=utf-8/);
    assert.ok(Date.parse(r.headers.get('x-report-as-of')) >= Date.parse(displayed.asOf));
    const empty = await request(s.hr, path + '/export?planId=' + s.emptyPlan._id);
    assert.equal(empty.text.split('\r\n').length, 2);
    assert.ok(Number.isFinite(Date.parse(empty.headers.get('x-report-as-of'))));
  });
  await t.test('real CSV quoting neutralizes control/format prefixes and preserves quoted newlines', async () => {
    const title = String.fromCharCode(0x200b) + '  =SUM("A1")\nsecond line';
    await db.collection('goals').updateOne({
      _id: new mongoose.Types.ObjectId(s.root.id)
    }, {
      $set: {
        title
      }
    });
    const r = await request(s.hr, path + '/export');
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('"\'' + String.fromCharCode(0x200b) + '  =SUM(""A1"")\nsecond line"'));
  });
  await t.test('a single read snapshot preserves old rows, unit labels and statistics during concurrent writes', async child => {
    const Goal = f.models.Goal,
      original = Goal.aggregate.bind(Goal);
    let triggered = false;
    const mock = child.mock.method(Goal, 'aggregate', (...args) => {
      const a = original(...args);
      if (!triggered && args[0].some(x => x.$limit === 2001)) {
        triggered = true;
        const exec = a.exec.bind(a);
        a.exec = async () => {
          await db.collection('goals').updateOne({
            _id: new mongoose.Types.ObjectId(s.root.id)
          }, {
            $set: {
              status: 'cancelled'
            }
          });
          await db.collection('departments').updateOne({
            _id: s.department._id
          }, {
            $set: {
              name: 'Concurrent department name'
            }
          });
          return exec();
        };
      }
      return a;
    });
    const first = await read();
    mock.mock.restore();
    assert.equal(triggered, true);
    assert.equal(first.summary.active, 2);
    assert.equal(first.summary.cancelled, 1);
    assert.equal(first.rows.find(g => g.id === s.done.id).department.title, 'Engineering');
    const next = await read();
    assert.equal(next.summary.active, 1);
    assert.equal(next.summary.cancelled, 2);
    assert.equal(next.rows.find(g => g.id === s.done.id).department.title, 'Concurrent department name');
  });
  await t.test('complete authorized dataset limit rejects rather than truncating even under narrow filters', async () => {
    const rows = Array.from({
      length: 1995
    }, (_, i) => ({
      _id: new mongoose.Types.ObjectId(),
      organizationId: f.org._id,
      planId: s.plan._id,
      title: 'Legacy bulk ' + i,
      level: 'individual',
      status: 'active',
      ownerEmployeeId: s.owner.employee._id,
      createdBy: s.hr.user._id
    }));
    await db.collection('goals').insertMany(rows);
    assert.equal((await read()).summary.total, 2000);
    await db.collection('goals').insertOne({
      ...rows[0],
      _id: new mongoose.Types.ObjectId()
    });
    for (const q of ['', '?status=draft', '/export']) {
      const r = await request(s.hr, path + q);
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'INCOMPLETE');
      assert.equal(r.body.data, undefined);
    }
  });
  await t.test('response capacity fails explicitly with no partial JSON or CSV', async () => {
    await db.collection('goals').updateOne({
      _id: new mongoose.Types.ObjectId(s.root.id)
    }, {
      $set: {
        title: 'x'.repeat(8 * 1024 * 1024)
      }
    });
    for (const suffix of ['', '/export']) {
      const r = await request(s.hr, path + suffix);
      assert.equal(r.status, 409);
      assert.equal(r.body.data, undefined);
    }
  });
  await t.test('report and export perform no writes to business, history, review or rating state', async () => {
    const before = await f.snapshot(),
      commands = [],
      client = mongoose.connection.getClient(),
      listen = e => commands.push(e.commandName);
    client.on('commandStarted', listen);
    try {
      for (const actor of [s.hr, s.admin, s.owner, s.manager, s.peer]) {
        assert.equal((await request(actor, path)).status, 200);
        await request(actor, path + '/export');
      }
      await request(s.peer, path + '?departmentId=' + s.otherDepartment._id);
      assert.deepEqual(await f.snapshot(), before);
      assert.ok(!commands.some(x => ['insert', 'update', 'delete', 'findAndModify', 'create', 'createIndexes', 'drop', 'collMod'].includes(x)), commands.join(','));
    } finally {
      client.off('commandStarted', listen);
    }
  });
});
