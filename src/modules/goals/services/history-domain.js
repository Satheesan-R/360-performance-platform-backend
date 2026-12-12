'use strict';

const TYPES = Object.freeze({
  goal_created: 'definition',
  definition_changed: 'definition',
  kr_created: 'definition',
  kr_updated: 'definition',
  approval_submitted: 'approval',
  approval_withdrawn: 'approval',
  approval_approved: 'approval',
  approval_changes_requested: 'approval',
  approval_rejected: 'approval',
  check_in_submitted: 'measurement',
  check_in_corrected: 'measurement',
  verification_accepted: 'verification',
  verification_rejected: 'verification',
  aggregation_changed: 'aggregation',
  progress_recalculated: 'aggregation',
  completion_requested: 'completion',
  completion_confirmed: 'completion',
  completion_rejected: 'completion',
  goal_activated: 'lifecycle',
  goal_cancelled: 'lifecycle',
  plan_closed: 'lifecycle',
  plan_archived: 'lifecycle'
});
function assert(ok, status, code, message) {
  if (!ok) throw Object.assign(new Error(message), {
    status,
    code
  });
}
const text = (v, max = 2000) => typeof v === 'string' ? v.slice(0, max) : null;
const int = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const num = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
const pct = v => num(v) !== null && v >= 0 && v <= 100 ? v : null;
const progress = v => ({
  reported: pct(v?.reported),
  verified: pct(v?.verified)
});
function safeLink(s) {
  try {
    const u = new URL(s);
    return typeof s === 'string' && s.length <= 2048 && u.protocol === 'https:' && !!u.hostname && !u.username && !u.password && !/[\s\\]/.test(s);
  } catch {
    return false;
  }
}
function validDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return Number.isFinite(+d) && d.toISOString().slice(0, 10) === s;
}
function parseQuery(raw = {}) {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 400, 'INVALID_QUERY', 'Invalid history query.');
  const allowed = ['category', 'from', 'to', 'limit', 'cursor'];
  assert(Object.keys(raw).every(k => allowed.includes(k)), 400, 'INVALID_QUERY', 'Unknown history filter.');
  const q = {};
  if (raw.category !== undefined) {
    assert(typeof raw.category === 'string' && Object.values(TYPES).includes(raw.category), 400, 'INVALID_QUERY', 'Invalid event category.');
    q.category = raw.category;
  }
  for (const k of ['from', 'to']) if (raw[k] !== undefined) {
    assert(validDay(raw[k]), 400, 'INVALID_QUERY', 'Use a valid UTC date.');
    q[k] = raw[k];
  }
  assert(!q.from || !q.to || q.from <= q.to, 400, 'INVALID_QUERY', 'Invalid date interval.');
  if (raw.limit !== undefined) {
    assert(typeof raw.limit === 'number' && Number.isSafeInteger(raw.limit) || typeof raw.limit === 'string' && /^\d+$/.test(raw.limit), 400, 'INVALID_QUERY', 'Invalid limit.');
    q.limit = Number(raw.limit);
  }
  q.limit ??= 20;
  assert(q.limit >= 1 && q.limit <= 100, 400, 'INVALID_QUERY', 'Limit must be 1..100.');
  if (raw.cursor !== undefined) {
    assert(typeof raw.cursor === 'string' && raw.cursor.length <= 4096 && raw.cursor.length > 0, 400, 'INVALID_QUERY', 'Invalid cursor.');
    q.cursor = raw.cursor;
  }
  return q;
}
// Grants are computed by trusted server policy per record. Never accept from HTTP.
function project(e, grant) {
  assert(grant?.view === true, 403, 'FORBIDDEN', 'History unavailable.');
  assert(typeof e.id === 'string' && e.id && Number.isSafeInteger(e.sequence) && e.sequence > 0 && Object.hasOwn(TYPES, e.type) && Number.isFinite(Date.parse(e.occurredAt)), 409, 'INVALID_HISTORY', 'History unavailable.');
  const m = e.measurement;
  const a = e.aggregation;
  const w = e.workflow;
  return {
    id: e.id,
    occurredAt: new Date(e.occurredAt).toISOString(),
    type: e.type,
    category: TYPES[e.type],
    actorName: grant.actor === true ? text(e.actorName, 160) : null,
    version: grant.revisions === true ? int(e.version) : null,
    approvalRevision: grant.revisions === true ? int(e.approvalRevision) : null,
    checkInRevision: grant.revisions === true ? int(e.checkInRevision) : null,
    completionRevision: grant.revisions === true ? int(e.completionRevision) : null,
    reason: grant.reason === true ? text(e.reason) : null,
    measurement: grant.measurement === true && m ? {
      krTitle: text(m.krTitle, 160),
      actual: num(m.actual),
      baseline: num(m.baseline),
      target: num(m.target),
      unit: text(m.unit, 40),
      sequence: int(m.sequence),
      correctsSequence: int(m.correctsSequence),
      status: ['pending', 'accepted', 'rejected'].includes(m.status) ? m.status : null
    } : null,
    workflow: grant.workflow === true && w ? {
      from: text(w.from, 80),
      to: text(w.to, 80)
    } : null,
    aggregation: grant.aggregation === true && a ? {
      mode: text(a.mode, 40),
      ownShareBps: int(a.ownShareBps),
      childShareBps: int(a.childShareBps),
      contributors: Array.isArray(a.contributors) ? a.contributors.map(c => ({
        title: text(c.title, 160),
        weightBps: int(c.weightBps)
      })) : []
    } : null,
    progress: grant.progress === true && e.progress ? {
      before: progress(e.progress.before),
      after: progress(e.progress.after)
    } : null,
    evidenceLinks: grant.evidence === true && Array.isArray(e.evidenceLinks) ? e.evidenceLinks.filter(safeLink) : [],
    restricted: ['actor', 'reason', 'measurement', 'workflow', 'aggregation', 'progress', 'evidence', 'revisions'].some(k => grant[k] !== true)
  };
}
module.exports = {
  TYPES,
  assert,
  parseQuery,
  project,
  safeLink,
  validDay
};
