'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose'),
  jwt = require('jsonwebtoken'),
  crypto = require('crypto');
process.env.JWT_SECRET ||= 'stage15-isolated-report-secret';
process.env.GOAL_HISTORY_CURSOR_KEY ||= '15'.repeat(32);
const app = require('../src/app');
const models = {
  Organization: require('../src/modules/organization/models/organization'),
  Department: require('../src/modules/organization/models/department'),
  Team: require('../src/modules/organization/models/team'),
  Employee: require('../src/modules/auth/models/employee'),
  User: require('../src/modules/auth/models/usermodel'),
  GoalPlan: require('../src/modules/goals/models/goalplan'),
  Goal: require('../src/modules/goals/models/goal'),
  KeyResult: require('../src/modules/goals/models/keyresult')
};
async function createFixture(t, envName) {
  let fixture,
    readerCreated = false;
  const reader = 'stage15ReportReader';
  // Registered before the existing fixture's operator teardown.
  t.after(async () => {
    if (readerCreated) await fixture.db.command({
      dropUser: reader
    });
  });
  fixture = await require('./fixtures/history-test-context').authenticatedFixture(t, envName);
  const {
      db
    } = fixture,
    server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  t.after(() => new Promise(r => server.close(r)));
  let serial = 0;
  const org = await models.Organization.create({
    name: 'Reports isolated',
    code: 'R15',
    status: 'active',
    timezone: 'Asia/Colombo'
  });
  async function person(role = 'employee', extra = {}) {
    const e = await models.Employee.create({
      organizationId: org._id,
      firstName: 'Stage15',
      lastName: 'Person' + ++serial,
      employeeNumber: 'R15-' + serial,
      workEmail: 'r15-' + serial + '@example.test',
      ...extra
    });
    const u = await models.User.create({
      employee: e._id,
      email: e.workEmail,
      role,
      status: 'active'
    });
    await models.Employee.updateOne({
      _id: e._id
    }, {
      $set: {
        user: u._id
      }
    });
    return {
      employee: e,
      user: u,
      token: jwt.sign({
        id: String(u._id),
        role: 'admin'
      }, process.env.JWT_SECRET)
    };
  }
  async function request(actor, path, body, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/goals' + path, {
      method,
      headers: {
        ...(actor ? {
          Authorization: 'Bearer ' + actor.token
        } : {}),
        ...(body !== undefined ? {
          'Content-Type': 'application/json'
        } : {})
      },
      ...(body !== undefined ? {
        body: JSON.stringify(body)
      } : {})
    });
    const bytes = Buffer.from(await res.arrayBuffer()),
      text = bytes.toString('utf8');
    return {
      status: res.status,
      headers: res.headers,
      bytes,
      text,
      body: res.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null
    };
  }
  const ok = (r, status = 200) => {
    assert.equal(r.status, status, r.text);
    return r.body.data;
  };
  async function snapshot() {
    const state = {};
    for (const c of (await db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name))) state[c.name] = await db.collection(c.name).find().sort({
      _id: 1
    }).toArray();
    return state;
  }
  async function restore(state) {
    for (const c of await db.listCollections().toArray()) {
      await db.collection(c.name).deleteMany({});
      if (state[c.name]?.length) await db.collection(c.name).insertMany(state[c.name]);
    }
  }
  async function readOnly() {
    const password = crypto.randomBytes(24).toString('hex'),
      uri = new URL(process.env[envName]),
      name = uri.pathname.slice(1);
    await db.command({
      createUser: reader,
      pwd: password,
      roles: [{
        role: 'read',
        db: name
      }]
    });
    readerCreated = true;
    uri.username = reader;
    uri.password = password;
    uri.searchParams.set('authSource', name);
    await mongoose.disconnect();
    await mongoose.connect(uri.toString(), {
      autoIndex: false,
      autoCreate: false,
      monitorCommands: true
    });
  }
  return {
    db,
    org,
    person,
    request,
    ok,
    snapshot,
    restore,
    readOnly,
    models
  };
}
async function seed(f) {
  const {
    models: m,
    org,
    person,
    request,
    ok
  } = f;
  const department = await m.Department.create({
    organizationId: org._id,
    name: 'Engineering',
    code: 'R15-ENG'
  });
  const otherDepartment = await m.Department.create({
    organizationId: org._id,
    name: 'Restricted department',
    code: 'R15-PRIVATE'
  });
  const team = await m.Team.create({
    organizationId: org._id,
    departmentId: department._id,
    name: 'Backend',
    code: 'R15-BACK'
  });
  const otherTeam = await m.Team.create({
    organizationId: org._id,
    departmentId: otherDepartment._id,
    name: 'Restricted team',
    code: 'R15-PRIVATE'
  });
  const manager = await person('tech_lead', {
    departmentId: department._id,
    teamId: team._id
  });
  await m.Team.updateOne({
    _id: team._id
  }, {
    $set: {
      teamLeadEmployeeId: manager.employee._id
    }
  });
  const owner = await person('employee', {
    departmentId: department._id,
    teamId: team._id,
    managerId: manager.employee._id
  });
  const peer = await person('employee', {
    departmentId: otherDepartment._id,
    teamId: otherTeam._id
  });
  const hr = await person('hr'),
    admin = await person('admin');
  const plan = await m.GoalPlan.create({
    organizationId: org._id,
    name: 'Delivery',
    status: 'active',
    startDate: '2000-01-01',
    endDate: '2099-12-31',
    approvalRequired: true,
    graceDays: 5,
    version: 1,
    createdBy: hr.user._id
  });
  const emptyPlan = await m.GoalPlan.create({
    organizationId: org._id,
    name: 'Empty Plan',
    status: 'closed',
    startDate: '2000-01-01',
    endDate: '2099-12-31',
    createdBy: hr.user._id
  });
  async function rev(id, completion = false) {
    const g = await m.Goal.findById(id).lean();
    return {
      expectedVersion: g.version,
      expectedApprovalRevision: g.approvalRevision,
      expectedCheckInRevision: g.checkInRevision,
      ...(completion ? {
        expectedCompletionRevision: g.completionRevision
      } : {})
    };
  }
  async function goal(scope, title, {
    parent = null,
    draft = false,
    accepted = null,
    pending = null,
    completed = false
  } = {}) {
    const p = '/objectives',
      payload = {
        mode: scope === 'individual' ? 'propose' : 'assign',
        scope,
        title,
        planId: String(plan._id),
        ...(scope !== 'individual' ? {
          ownerId: String(owner.employee._id)
        } : {}),
        ...(scope === 'department' ? {
          departmentId: String(department._id)
        } : {}),
        ...(scope === 'team' ? {
          teamId: String(team._id)
        } : {}),
        ...(parent ? {
          parentId: parent.id
        } : scope === 'organization' ? {} : {
          standaloneReason: 'Independent outcome'
        })
      };
    const id = ok(await request(scope === 'individual' ? owner : hr, p, payload), 201).id,
      path = p + '/' + id;
    if (draft) return {
      id,
      path
    };
    ok(await request(hr, path + '/key-results', {
      title: 'Delivered items',
      type: 'increase',
      baseline: 0,
      target: 100,
      unit: 'items',
      evidenceRequired: false,
      expectedVersion: 1
    }), 201);
    const key = await m.KeyResult.findOne({
      goalId: id
    }).lean();
    let v = await rev(id);
    ok(await request(owner, path + '/approval/submissions', {
      expectedVersion: v.expectedVersion,
      expectedApprovalRevision: v.expectedApprovalRevision
    }));
    const submitted = await m.Goal.findById(id).lean();
    v = await rev(id);
    ok(await request(manager, path + '/approval/submissions/' + submitted.currentSubmissionId + '/decision', {
      expectedVersion: v.expectedVersion,
      expectedApprovalRevision: v.expectedApprovalRevision,
      decision: 'approve',
      confirmed: true
    }));
    v = await rev(id);
    ok(await request(owner, path + '/activate', {
      expectedVersion: v.expectedVersion,
      expectedApprovalRevision: v.expectedApprovalRevision
    }));
    let record;
    if (accepted !== null) {
      record = ok(await request(owner, path + '/key-results/' + key._id + '/check-ins', {
        ...(await rev(id)),
        actual: accepted,
        comment: 'PRIVATE measurement note',
        evidenceLinks: ['https://example.test/PRIVATE-evidence']
      }), 201).record;
      ok(await request(manager, path + '/key-results/' + key._id + '/check-ins/' + record.id + '/decision', {
        ...(await rev(id)),
        expectedSequence: record.sequence,
        decision: 'accepted',
        reason: 'PRIVATE source decision',
        confirmed: true
      }));
    }
    if (pending !== null) record = ok(await request(owner, path + '/key-results/' + key._id + '/check-ins', {
      ...(await rev(id)),
      actual: pending,
      comment: 'PRIVATE pending note',
      evidenceLinks: []
    }), 201).record;
    if (completed) {
      const r = ok(await request(owner, path + '/completion-requests', {
        ...(await rev(id, true)),
        reason: 'PRIVATE completion proof',
        confirmed: true
      }), 201);
      ok(await request(manager, path + '/completion-requests/' + r.requestId + '/decision', {
        ...(await rev(id, true)),
        decision: 'confirmed',
        reason: 'PRIVATE confirmation',
        confirmed: true
      }));
    }
    return {
      id,
      path,
      key,
      record
    };
  }
  const root = await goal('organization', '=SUM(A1)', {
    accepted: 60,
    pending: 80
  });
  const done = await goal('department', 'Completed department outcome', {
    parent: root,
    accepted: 100,
    completed: true
  });
  const zero = await goal('team', 'Zero active team outcome', {
    parent: root
  });
  const draft = await goal('individual', 'Draft personal outcome', {
    parent: zero,
    draft: true
  });
  const cancelled = await m.Goal.create({
    organizationId: org._id,
    planId: plan._id,
    title: 'Historical cancelled',
    level: 'individual',
    ownerEmployeeId: owner.employee._id,
    departmentId: department._id,
    teamId: team._id,
    status: 'cancelled',
    createdBy: hr.user._id,
    reportedProgress: 20,
    verifiedProgress: 0
  });
  return {
    department,
    otherDepartment,
    team,
    otherTeam,
    manager,
    owner,
    peer,
    hr,
    admin,
    plan,
    emptyPlan,
    root,
    done,
    zero,
    draft,
    cancelled,
    rev
  };
}
module.exports = {
  createFixture,
  seed
};
if (require.main === module) test('Stage15 real MongoDB read-only database enforcement and repository authorization', {
  skip: !process.env.GOALS_REPORTS_AUTH_TEST_URI
}, async t => {
  const f = await createFixture(t, 'GOALS_REPORTS_AUTH_TEST_URI'),
    s = await seed(f);
  await f.readOnly();
  const service = require('../src/modules/goals/services/reports.service').createReportsService(require('../src/modules/goals/services/reports.repository').createReportsRepository());
  const auth = a => ({
      id: String(a.user._id),
      role: 'admin'
    }),
    before = await f.snapshot();
  await t.test('native application writes to Goal and Review collections are denied by MongoDB', async () => {
    await assert.rejects(mongoose.connection.db.collection('goals').updateOne({
      _id: new mongoose.Types.ObjectId(s.root.id)
    }, {
      $set: {
        reportedProgress: 99
      }
    }), {
      code: 13
    });
    await assert.rejects(mongoose.connection.db.collection('reviewCycles').insertOne({
      name: 'forbidden rating write'
    }), {
      code: 13
    });
  });
  await t.test('unmocked production repository and both service paths work with read-only permissions', async () => {
    const report = await service.get(auth(s.hr), {}),
      csv = await service.exportCsv(auth(s.hr), {});
    assert.equal(report.summary.total, 5);
    assert.ok(csv.csv.includes('Delivery'));
    assert.equal(report.summary.reported.average, 60);
  });
  await t.test('JWT role claims do not grant export privileges to ordinary employees or managers', async () => {
    for (const a of [s.owner, s.manager, s.peer]) {
      assert.equal((await service.get(auth(a), {})).canExport, false);
      await assert.rejects(service.exportCsv(auth(a), {}), {
        status: 403
      });
    }
  });
  await t.test('all successful and denied operations leave every application document unchanged', async () => assert.deepEqual(await f.snapshot(), before));
});
