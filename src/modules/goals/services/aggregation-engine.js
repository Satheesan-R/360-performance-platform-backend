'use strict';

const {
  assert
} = require('./check-in.validation');
const levels = ['organization', 'department', 'team', 'individual'];
const ownConfig = () => ({
  mode: 'own_key_results',
  ownShareBps: 10000,
  childShareBps: 0,
  children: []
});
const exact = (x, keys) => x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(x, k));
const points = n => Number.isSafeInteger(n) && n >= 0 && n <= 10000;
const validProgress = n => n === null || typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
function validateConfig(c) {
  assert(exact(c, ['mode', 'ownShareBps', 'childShareBps', 'children']) && ['own_key_results', 'children_only', 'blended'].includes(c.mode) && points(c.ownShareBps) && points(c.childShareBps) && c.ownShareBps + c.childShareBps === 10000 && Array.isArray(c.children) && c.children.length <= 2000, 400, 'INVALID_CONFIG', 'Invalid aggregation configuration.');
  const ids = new Set();
  for (const x of c.children) {
    assert(exact(x, ['goalId', 'weightBps']) && typeof x.goalId === 'string' && x.goalId.length > 0 && x.goalId.length <= 128 && !ids.has(x.goalId) && points(x.weightBps) && x.weightBps > 0, 400, 'INVALID_WEIGHT', 'Use unique child IDs and positive weights.');
    ids.add(x.goalId);
  }
  assert(c.mode === 'own_key_results' ? c.ownShareBps === 10000 && !c.children.length : c.children.length > 0 && c.children.reduce((s, x) => s + x.weightBps, 0) === 10000 && (c.mode === 'children_only' ? c.ownShareBps === 0 : c.ownShareBps > 0 && c.childShareBps > 0), 400, 'INVALID_WEIGHTS', 'Invalid mode shares or child weight total.');
  return c;
}
function validEdge(parent, child) {
  return child && child.id !== parent.id && child.parentId === parent.id && child.planId === parent.planId && child.organizationId === parent.organizationId && levels.includes(parent.scope) && levels.includes(child.scope) && levels.indexOf(child.scope) > levels.indexOf(parent.scope);
}
function validateProjection(p) {
  assert(p && validProgress(p.reported) && validProgress(p.verified) && typeof p.verificationIncomplete === 'boolean', 409, 'PROGRESS_UNAVAILABLE', 'Trusted progress projection required.');
  return p;
}
function combine(c, own, children) {
  validateConfig(c);
  const calc = k => {
    let result = 0;
    if (c.ownShareBps) {
      const n = validateProjection(own)[k];
      if (n === null) return null;
      result += n * c.ownShareBps / 10000;
    }
    if (c.childShareBps) {
      let sum = 0;
      for (const x of c.children) {
        const p = validateProjection(children.get(x.goalId));
        if (p[k] === null) return null;
        sum += p[k] * x.weightBps / 10000;
      }
      result += sum * c.childShareBps / 10000;
    }
    return Math.max(0, Math.min(100, result));
  };
  const reported = calc('reported'),
    verified = calc('verified');
  return {
    reported,
    verified,
    verificationIncomplete: verified === null || Boolean(c.ownShareBps && own.verificationIncomplete) || Boolean(c.childShareBps && c.children.some(x => children.get(x.goalId).verificationIncomplete))
  };
}
// Input is a trusted COMPLETE Plan graph from the transaction, not client-visible records.
// Own projections must be derived from complete valid histories using UI10/11 logic.
function graphContext({
  goals,
  planId,
  organizationId,
  complete
}) {
  assert(complete === true && Array.isArray(goals) && goals.length <= 2000, 409, 'INCOMPLETE_GRAPH', 'Complete bounded Plan graph required.');
  const map = new Map(),
    reverse = new Map();
  for (const g of goals) {
    assert(g && typeof g.id === 'string' && g.id && !map.has(g.id) && g.planId === planId && g.organizationId === organizationId && levels.includes(g.scope) && ['draft', 'active', 'completed', 'cancelled'].includes(g.status), 409, 'INVALID_GRAPH', 'Invalid Plan graph.');
    map.set(g.id, g);
  }
  for (const g of map.values()) {
    const c = validateConfig(g.configuration);
    assert(g.scope !== 'individual' || c.mode === 'own_key_results', 409, 'INVALID_GRAPH', 'Individual cannot aggregate children.');
    assert(!c.ownShareBps || g.ownKRCount > 0 || g.status === 'draft' || g.status === 'cancelled', 409, 'INVALID_GRAPH', 'Own KRs required.');
    if (g.parentId !== null) {
      assert(validEdge(map.get(g.parentId) || {}, g), 409, 'INVALID_GRAPH', 'Invalid parent chain.');
    }
    for (const x of c.children) {
      const ch = map.get(x.goalId);
      assert(validEdge(g, ch) && ['active', 'completed', 'cancelled'].includes(ch.status), 409, 'INVALID_GRAPH', 'Invalid configured contribution.');
      reverse.set(ch.id, [...(reverse.get(ch.id) || []), g.id]);
    }
  }
  return {
    map,
    reverse
  };
}
function calculateAffected(context, changedIds) {
  assert(context.planStatus === 'active', 409, 'LOCKED', 'Only active Plans may recalculate committed progress.');
  const {
    map,
    reverse
  } = graphContext(context);
  const affected = new Set();
  function ascend(id) {
    assert(map.has(id), 409, 'INVALID_GRAPH', 'Changed Goal unavailable.');
    if (affected.has(id)) return;
    affected.add(id);
    for (const parent of reverse.get(id) || []) if (map.get(parent).status !== 'draft' && map.get(parent).status !== 'cancelled') ascend(parent);
  }
  changedIds.forEach(ascend);
  const memo = new Map(),
    visiting = new Set();
  function visit(id) {
    if (memo.has(id)) return memo.get(id);
    const g = map.get(id);
    assert(g && !visiting.has(id), 409, 'INVALID_GRAPH', 'Invalid recursion.');
    visiting.add(id);
    let p;
    if (g.status === 'cancelled') p = {
      reported: 0,
      verified: 0,
      verificationIncomplete: true
    };else if (g.status === 'completed') {
      assert(!affected.has(id), 409, 'FROZEN_CONTRIBUTOR', 'Completed Goal would change; resolve via approved policy.');
      p = validateProjection(g.currentProgress);
    } else {
      assert(g.status === 'active', 409, 'LOCKED', 'Draft contribution cannot change approved progress.');
      const children = new Map(g.configuration.children.map(x => [x.goalId, visit(x.goalId)]));
      p = combine(g.configuration, g.ownProgress, children);
    }
    visiting.delete(id);
    memo.set(id, p);
    return p;
  }
  // Recalculate active dependants; stop at draft branches (configuration is not effective yet).
  for (const id of affected) {
    const g = map.get(id);
    if (g.status === 'draft' || g.status === 'cancelled') continue;
    visit(id);
  }
  return [...memo].filter(([id]) => affected.has(id) && map.get(id).status === 'active').map(([id, progress]) => ({
    id,
    progress
  }));
}
function validateProposal(parent, c, candidates) {
  validateConfig(c);
  assert(parent.scope !== 'individual' || c.mode === 'own_key_results', 400, 'INVALID_SCOPE', 'Individual Goals use own KRs.');
  assert(!c.ownShareBps || parent.ownKRCount > 0, 400, 'KR_REQUIRED', 'Own Key Results required.');
  const map = new Map(candidates.map(x => [x.id, x]));
  assert(map.size === candidates.length, 409, 'INVALID_GRAPH', 'Duplicate candidate.');
  for (const x of c.children) {
    const ch = map.get(x.goalId);
    assert(validEdge(parent, ch) && ch.authorized === true, 403, 'FORBIDDEN', 'Child unavailable.');
    const retained = parent.configuration.children.some(y => y.goalId === x.goalId && y.weightBps === x.weightBps);
    assert(ch.status === 'cancelled' ? retained : ch.canContribute === true && ['active', 'completed'].includes(ch.status), 409, 'INELIGIBLE_CHILD', 'Child ineligible.');
  }
  return c;
}
module.exports = {
  ownConfig,
  validateConfig,
  validateProposal,
  combine,
  calculateAffected,
  validEdge,
  validateProjection,
  graphContext
};
