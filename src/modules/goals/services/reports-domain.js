'use strict';

const scopes = ['organization', 'department', 'team', 'individual'],
  statuses = ['draft', 'active', 'completed', 'cancelled'];
class ReportError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, {
      status,
      statusCode: status,
      code
    });
  }
}
const fail = (status, code, message) => {
  throw new ReportError(status, code, message);
};
function parseQuery(q = {}) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) fail(400, 'INVALID_FILTER', 'Invalid report filter.');
  const result = {
    planId: '',
    scope: 'all',
    status: 'all',
    departmentId: '',
    teamId: '',
    search: ''
  };
  for (const [k, v] of Object.entries(q)) {
    if (!Object.hasOwn(result, k) || typeof v !== 'string' || v.length > (k === 'search' ? 160 : 128)) fail(400, 'INVALID_FILTER', 'Invalid report filter.');
    result[k] = v.trim();
  }
  if (!['all', ...scopes].includes(result.scope) || !['all', ...statuses].includes(result.status)) fail(400, 'INVALID_FILTER', 'Invalid report filter.');
  for (const k of ['planId', 'departmentId', 'teamId']) if (result[k]) {
    if (!/^[a-f0-9]{24}$/i.test(result[k])) fail(400, 'INVALID_FILTER', 'Invalid report filter.');
    result[k] = result[k].toLowerCase();
  }
  return result;
}
const validProgress = x => x === null || typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100;
function summary(rows) {
  const eligible = rows.filter(r => ['active', 'completed'].includes(r.status));
  const stat = k => {
    const a = eligible.map(r => r[k]).filter(v => v !== null);
    return {
      average: a.length ? a.reduce((s, v) => s + v, 0) / a.length : null,
      available: a.length,
      eligible: eligible.length
    };
  };
  const count = s => rows.filter(r => r.status === s).length;
  return {
    total: rows.length,
    draft: count('draft'),
    active: count('active'),
    completed: count('completed'),
    cancelled: count('cancelled'),
    completionRate: eligible.length ? 100 * count('completed') / eligible.length : null,
    reported: stat('reportedProgress'),
    verified: stat('verifiedProgress'),
    verificationIncomplete: eligible.filter(r => r.verificationIncomplete === true).length,
    verificationUnknown: eligible.filter(r => r.verificationIncomplete === null).length
  };
}
function choices(xs) {
  const map = new Map();
  for (const x of xs.filter(Boolean)) {
    if (typeof x.id !== 'string' || !x.id || typeof x.title !== 'string' || map.has(x.id) && map.get(x.id).title !== x.title) fail(500, 'INVALID_DATA', 'Report unavailable.');
    map.set(x.id, { id:x.id, title:x.title });
  }
  return [...map.values()].sort((a,b)=>a.title.localeCompare(b.title)||a.id.localeCompare(b.id));
}
function groups(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const c = r[key];
    const id = c?.id ?? null;
    const g = m.get(id) || {
      id,
      title: c?.title ?? 'Unassigned / unavailable',
      rows: []
    };
    g.rows.push(r);
    m.set(id, g);
  }
  return [...m.values()].map(g => ({
    id: g.id,
    title: g.title,
    summary: summary(g.rows)
  })).sort((a, b) => a.title.localeCompare(b.title));
}
function buildReport(ctx, q) {
  if (!ctx || ctx.allowed !== true || !ctx.organizationId) fail(403, 'FORBIDDEN', 'Report unavailable.');
  if (ctx.complete !== true || !Array.isArray(ctx.goals) || ctx.goals.length > 2000 || !Array.isArray(ctx.plans)) fail(409, 'INCOMPLETE', 'Complete authorized dataset required.');
  if (!Number.isFinite(Date.parse(ctx.asOf))) fail(500, 'INVALID_DATA', 'Report unavailable.');
  const plans = choices(ctx.plans);
  const planMap = new Map(plans.map(p => [p.id, p.title]));
  const seen = new Set();
  const safeChoice = c => c && typeof c.id === 'string' && c.id && typeof c.title === 'string' ? {
    id: c.id,
    title: c.title
  } : null;
  const rows = ctx.goals.map(g => {
    if (!g.id || typeof g.id !== 'string' || seen.has(g.id) || g.organizationId !== ctx.organizationId || !planMap.has(g.planId) || !scopes.includes(g.scope) || !statuses.includes(g.status) || typeof g.title !== 'string' || !validProgress(g.reportedProgress) || !validProgress(g.verifiedProgress) || ![true, false, null].includes(g.verificationIncomplete)) fail(500, 'INVALID_DATA', 'Report unavailable.');
    seen.add(g.id);
    return {
      id: g.id,
      title: g.title,
      planId: g.planId,
      planTitle: planMap.get(g.planId),
      scope: g.scope,
      status: g.status,
      ownerName: typeof g.ownerName === 'string' ? g.ownerName : null,
      department: safeChoice(g.department),
      team: safeChoice(g.team),
      reportedProgress: g.reportedProgress,
      verifiedProgress: g.verifiedProgress,
      verificationIncomplete: g.verificationIncomplete,
      canViewDetails: g.canViewDetails === true,
      canViewHistory: g.canViewHistory === true
    };
  });
  const options = {
    plans,
    departments: choices(rows.map(r => r.department)),
    teams: choices(rows.map(r => r.team))
  };
  for (const [key, opts] of [['planId', options.plans], ['departmentId', options.departments], ['teamId', options.teams]]) if (q[key] && !opts.some(o => o.id === q[key])) fail(404, 'UNAVAILABLE', 'Report filter unavailable.');
  const term = q.search.toLowerCase();
  const filtered = rows.filter(r => (!q.planId || r.planId === q.planId) && (q.scope === 'all' || r.scope === q.scope) && (q.status === 'all' || r.status === q.status) && (!q.departmentId || r.department?.id === q.departmentId) && (!q.teamId || r.team?.id === q.teamId) && (!term || r.title.toLowerCase().includes(term) || (r.ownerName ?? '').toLowerCase().includes(term))).sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return {
    asOf: ctx.asOf,
    query: q,
    options,
    summary: summary(filtered),
    scopes: scopes.map(s => ({
      id: s,
      title: s,
      summary: summary(filtered.filter(r => r.scope === s))
    })),
    departments: groups(filtered, 'department'),
    teams: groups(filtered, 'team'),
    rows: filtered,
    canExport: ctx.canExport === true
  };
}
// Quote every field, escape quotes, and neutralize spreadsheet formula prefixes including leading whitespace/control characters.
function csvCell(value) {
  let s = value == null ? '' : String(value);
  if (/^[\s\p{Cc}\p{Cf}]*[=+\-@]|^[\t\r\n]/u.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
function toCsv(report) {
  if (report.canExport !== true) fail(403, 'FORBIDDEN', 'Export unavailable.');
  const headers = ['Report as of UTC', 'Plan', 'Goal', 'Scope', 'Owner', 'Department', 'Team', 'Lifecycle', 'Reported progress (%)', 'Verified progress (%)', 'Verification incomplete'];
  return '\uFEFF' + [headers, ...report.rows.map(r => [report.asOf, r.planTitle, r.title, r.scope, r.ownerName, r.department?.title, r.team?.title, r.status, r.reportedProgress, r.verifiedProgress, r.verificationIncomplete])].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
module.exports = {
  ReportError,
  parseQuery,
  summary,
  buildReport,
  toCsv,
  csvCell
};
