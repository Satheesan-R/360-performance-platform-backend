'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose');
const {
  parseQuery,
  summary,
  buildReport,
  toCsv,
  csvCell
} = require('../src/modules/goals/services/reports-domain');
const {
  createReportsService
} = require('../src/modules/goals/services/reports.service');
const {
  createReportsRepository
} = require('../src/modules/goals/services/reports.repository');
const policy = require('../src/modules/goals/services/reports.policy');
const id = n => n.toString(16).padStart(24, '0');
const org = id(1),
  plan = id(2),
  department = {
    id: id(3),
    title: 'Engineering'
  },
  team = {
    id: id(4),
    title: 'Backend'
  };
function context() {
  const base = {
    organizationId: org,
    planId: plan,
    title: 'Goal',
    scope: 'individual',
    status: 'active',
    ownerName: 'Ada',
    department,
    team,
    reportedProgress: 80,
    verifiedProgress: 60,
    verificationIncomplete: true,
    canViewDetails: true,
    canViewHistory: true
  };
  return {
    allowed: true,
    organizationId: org,
    complete: true,
    asOf: '2026-12-11T08:00:00Z',
    plans: [{
      id: plan,
      title: 'Delivery'
    }, {
      id: id(5),
      title: 'Empty Plan'
    }],
    canExport: true,
    goals: [{
      ...base,
      id: id(10)
    }, {
      ...base,
      id: id(11),
      status: 'completed',
      reportedProgress: 100,
      verifiedProgress: 100,
      verificationIncomplete: false
    }, {
      ...base,
      id: id(12),
      status: 'draft',
      reportedProgress: 0,
      verifiedProgress: null,
      verificationIncomplete: null
    }, {
      ...base,
      id: id(13),
      status: 'cancelled',
      reportedProgress: 20,
      verifiedProgress: 0
    }, {
      ...base,
      id: id(14),
      scope: 'department',
      reportedProgress: 0,
      verifiedProgress: null,
      verificationIncomplete: null,
      team: null
    }]
  };
}
const report = (q = {}, c = context()) => buildReport(c, parseQuery(q));
test('lifecycle counts and completion use trusted status, not percentages', () => {
  const r = report();
  assert.deepEqual([r.summary.total, r.summary.active, r.summary.completed, r.summary.draft, r.summary.cancelled], [5, 2, 1, 1, 1]);
  assert.equal(r.summary.completionRate, 100 / 3);
  const c = context();
  c.goals = [{
    ...c.goals[0],
    reportedProgress: 100,
    verifiedProgress: 100
  }];
  assert.equal(report({}, c).summary.completed, 0);
});
test('progress channels retain zero and exclude missing values independently', () => {
  const s = report().summary;
  assert.deepEqual(s.reported, {
    average: 60,
    available: 3,
    eligible: 3
  });
  assert.deepEqual(s.verified, {
    average: 80,
    available: 2,
    eligible: 3
  });
  assert.equal(s.verificationIncomplete, 1);
  assert.equal(s.verificationUnknown, 1);
});
test('empty cohort has unavailable averages and completion rate', () => {
  const r = report({
    planId: id(5)
  });
  assert.equal(r.summary.total, 0);
  assert.equal(r.summary.reported.average, null);
  assert.equal(r.summary.completionRate, null);
});
test('all-null and confirmed-zero channels stay distinct', () => {
  const c = context();
  c.goals = [{
    ...c.goals[0],
    reportedProgress: null,
    verifiedProgress: 0,
    verificationIncomplete: null
  }];
  const r = report({}, c);
  assert.deepEqual(r.summary.reported, {
    average: null,
    available: 0,
    eligible: 1
  });
  assert.deepEqual(r.summary.verified, {
    average: 0,
    available: 1,
    eligible: 1
  });
});
test('filters update the identical rows, summaries and scope/unit dimensions', () => {
  const r = report({
    departmentId: department.id,
    teamId: team.id,
    status: 'active'
  });
  assert.equal(r.rows.length, 1);
  assert.equal(r.summary.total, 1);
  assert.equal(r.scopes.reduce((s, x) => s + x.summary.total, 0), 1);
  assert.equal(r.departments[0].summary.total, 1);
});
test('each organizational dimension counts a Goal once including unavailable groups', () => {
  const r = report();
  assert.equal(r.teams.reduce((s, g) => s + g.summary.total, 0), 5);
  assert.equal(r.departments.reduce((s, g) => s + g.summary.total, 0), 5);
  assert.equal(r.teams.find(g => g.id === null).summary.total, 1);
});
test('search is literal, case insensitive and only uses projected owner names', () => {
  assert.equal(report({
    search: '.*'
  }).rows.length, 0);
  assert.equal(report({
    search: 'ADA'
  }).rows.length, 5);
  const c = context();
  c.goals = c.goals.map(g => ({
    ...g,
    ownerName: null
  }));
  assert.equal(report({
    search: 'Ada'
  }, c).rows.length, 0);
});
for (const q of [null, [], {
  scope: ['all']
}, {
  ownerId: id(20)
}, {
  organizationId: org
}, {
  role: 'hr'
}, {
  scope: 'manager'
}, {
  status: 'approved'
}, {
  planId: 'bad'
}, {
  search: 'a'.repeat(161)
}]) test('invalid filter rejected ' + JSON.stringify(q), () => assert.throws(() => parseQuery(q), {
  status: 400
}));
test('ObjectId filters normalize uppercase and whitespace', () => assert.equal(parseQuery({
  planId: ' ABCDEF123456789012345678 '
}).planId, 'abcdef123456789012345678'));
test('unknown authorized-format Plan/unit IDs are indistinguishably unavailable', () => {
  for (const key of ['planId', 'departmentId', 'teamId']) assert.throws(() => report({
    [key]: id(99)
  }), {
    status: 404,
    code: 'UNAVAILABLE'
  });
});
for (const [name, mutate, status] of [['denied', c => c.allowed = false, 403], ['incomplete', c => c.complete = false, 409], ['cross organization', c => c.goals[0].organizationId = id(99), 500], ['foreign Plan', c => c.goals[0].planId = id(99), 500], ['duplicate Goal', c => c.goals.push(c.goals[0]), 500], ['invalid progress', c => c.goals[0].verifiedProgress = 101, 500], ['unknown completeness', c => c.goals[0].verificationIncomplete = undefined, 500], ['oversized', c => c.goals = Array.from({
  length: 2001
}, (_, i) => ({
  ...c.goals[0],
  id: id(i + 100)
})), 409]]) test('invalid context fails closed: ' + name, () => {
  const c = context();
  mutate(c);
  assert.throws(() => report({}, c), {
    status
  });
});
test('allowlisted report and CSV omit proof, evidence, notes and internal identities', () => {
  const c = context();
  c.goals = [{
    ...c.goals[0],
    actorUserId: 'PRIVATE',
    evidenceLinks: ['PRIVATE'],
    note: 'PRIVATE',
    snapshot: {
      secret: 'PRIVATE'
    },
    department: {
      ...department,
      secret: 'PRIVATE'
    }
  }];
  const r = report({}, c);
  assert.ok(!JSON.stringify(r).includes('PRIVATE'));
  assert.ok(!toCsv(r).includes('PRIVATE'));
});
test('CSV is BOM UTF8, quoted CRLF, complete filtered dataset, blanks for unavailable values', () => {
  const csv = toCsv(report({
    status: 'draft'
  }));
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.match(csv, /"draft","0","",""/);
  assert.equal(csv.split('\r\n').length, 3);
  assert.equal(toCsv(report({
    planId: id(5)
  })).split('\r\n').length, 2);
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
});
for (const prefix of ['=1+1', '+SUM(A1)', '-1+2', '@SUM(A1)', '  =cmd', '\tvalue', '\r=cmd', '\u0000=cmd', '\u200b=cmd', '\ufeff=cmd']) test('CSV formula neutralization ' + JSON.stringify(prefix), () => assert.equal(csvCell(prefix), '"\'' + prefix + '"'));
test('read permission never implies export permission; every export reloads context', async () => {
  let calls = 0;
  const svc = createReportsService({
    async loadAuthorizedContext(a, options) {
      calls++;
      assert.equal(options.exporting, calls === 2);
      return {
        ...context(),
        canExport: calls === 1
      };
    }
  });
  await svc.get({}, {});
  await assert.rejects(svc.exportCsv({}, {}), {
    status: 403
  });
  assert.equal(calls, 2);
});
test('export metadata has fresh report timestamp including empty exports', async () => {
  const svc = createReportsService({
    loadAuthorizedContext: async () => context()
  });
  const result = await svc.exportCsv({}, {
    planId: id(5)
  });
  assert.equal(result.asOf, context().asOf);
  assert.ok(result.csv.startsWith('\ufeff'));
});
test('stored projections are never repaired or recomputed by report policy', () => {
  const raw = {
    reportedProgress: 40,
    verifiedProgress: 0,
    verificationIncomplete: true
  };
  assert.deepEqual(policy.storedProjection(raw, {
    reportedProgress: 50,
    verifiedProgress: 0,
    verificationIncomplete: true
  }), {
    reportedProgress: null,
    verifiedProgress: 0,
    verificationIncomplete: true
  });
  assert.deepEqual(policy.storedProjection(raw, null), {
    reportedProgress: null,
    verifiedProgress: null,
    verificationIncomplete: null
  });
  assert.equal(raw.reportedProgress, 40);
});
function trusted(role = 'employee') {
  const employee = {
      _id: id(21),
      organizationId: org,
      user: id(20)
    },
    user = {
      _id: id(20),
      employee: id(21),
      status: 'active',
      role
    };
  return {
    allowed: true,
    organizationId: org,
    actor: {
      user,
      employee,
      organizationId: org,
      organizationStatus: 'active',
      admin: ['hr', 'admin'].includes(role),
      visibleTeamIds: [],
      visibleDepartmentIds: []
    }
  };
}
test('export policy requires approved persisted privilege and valid Employee/organization identity', () => {
  assert.equal(policy.canExport(trusted('hr')), true);
  assert.equal(policy.canExport(trusted('admin')), true);
  for (const role of ['employee', 'tech_lead', 'department_manager']) assert.equal(policy.canExport(trusted(role)), false);
  const c = trusted('hr');
  c.actor.employee.organizationId = id(99);
  assert.equal(policy.canExport(c), false);
});
test('unit label grants are independent from Goal visibility and stored grouping', () => {
  const c = trusted();
  c.actor.visibleDepartmentIds = [department.id];
  const units = policy.unitChoices(c, {
    Department: [{
      _id: department.id,
      organizationId: org,
      status: 'active',
      name: department.title
    }, {
      _id: id(77),
      organizationId: org,
      status: 'active',
      name: 'Private'
    }],
    Team: []
  });
  assert.equal(units.departments.size, 1);
  assert.equal(units.departments.has(id(77)), false);
});
test('HTTP actor adapter strips JWT role and rejects purpose tokens', () => {
  assert.deepEqual(policy.actorFromRequest({
    user: {
      id: id(20),
      role: 'admin',
      employeeId: id(21)
    }
  }), {
    id: id(20)
  });
  assert.throws(() => policy.actorFromRequest({
    user: {
      id: id(20),
      purpose: 'activation'
    }
  }), {
    status: 401
  });
});
test('repository requires real read context and complete one-to-one mapped authorized rows', async () => {
  let contextData = {
      ...trusted('hr'),
      plans: [{
        id: plan,
        organizationId: org,
        title: 'Delivery'
      }],
      canExport: true
    },
    pipeline;
  const adapters = {
    Goal: {
      aggregate(stages) {
        pipeline = stages;
        return {
          session() {
            return this;
          },
          async exec() {
            return [{
              _id: id(10)
            }];
          }
        };
      }
    },
    loadReportContext: async () => contextData,
    authorizedReportFilter: async () => ({
      ownerEmployeeId: id(21)
    }),
    mapAuthorizedRows: async () => [context().goals[0]],
    withReadContext: fn => fn({
      inTransaction: () => true
    })
  };
  const repo = createReportsRepository(adapters);
  assert.equal((await repo.loadAuthorizedContext({})).complete, true);
  assert.equal(pipeline[0].$match.organizationId.toString(), org);
  assert.deepEqual(pipeline.find(x => x.$limit), {
    $limit: 2001
  });
  contextData = {
    ...contextData,
    canExport: false
  };
  await assert.rejects(repo.loadAuthorizedContext({}, {
    exporting: true
  }), {
    status: 403
  });
  await assert.rejects(createReportsRepository({
    ...adapters,
    withReadContext: fn => fn(null)
  }).loadAuthorizedContext({}), {
    status: 503
  });
  await assert.rejects(createReportsRepository({
    ...adapters,
    mapAuthorizedRows: async () => []
  }).loadAuthorizedContext({}), {
    status: 500
  });
});
test('only the two authenticated GET report routes are registered', () => {
  const rows = [],
    router = {
      get: (...args) => rows.push(args)
    },
    auth = () => {},
    controller = {
      get() {},
      exportCsv() {}
    };
  require('../src/modules/goals/routes/reports.routes').registerReportsRoutes(router, auth, controller);
  assert.deepEqual(rows.map(r => r[0]), ['/progress-reports', '/progress-reports/export']);
  for (const row of rows) { let header; row[1]({}, {set:(k,v)=>{header=[k,v];}},()=>{}); assert.deepEqual(header,['Cache-Control','private, no-store']); }
});

test('malformed and conflicting authorized Plan labels fail closed',()=>{for(const plans of [[{id:plan,title:{secret:'private'}}],[{id:plan,title:'One'},{id:plan,title:'Two'}]])assert.throws(()=>report({}, {...context(),plans}),{status:500});});
