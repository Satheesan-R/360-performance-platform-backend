'use strict';

const {
  assert,
  progress,
  validDefinition,
  safeEvidenceLink
} = require('./check-in.validation');
const {
  validateConfig,
  validEdge
} = require('./aggregation-engine');
const {
  createHash
} = require('node:crypto');
const sha = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
// Trusted complete graph, including full histories and server-validated decision provenance.
// Never use client-visible records or rounded cached progress as completion proof.
function evaluateCompletion(context, goalId) {
  const {
    goals,
    planId,
    organizationId,
    complete
  } = context;
  assert(complete === true && Array.isArray(goals) && goals.length <= 2000, 409, 'INCOMPLETE_GRAPH', 'Completion evidence unavailable.');
  const map = new Map();
  for (const g of goals) {
    assert(g && typeof g.id === 'string' && g.id && !map.has(g.id) && g.planId === planId && g.organizationId === organizationId && ['organization', 'department', 'team', 'individual'].includes(g.scope) && ['draft', 'active', 'completed', 'cancelled'].includes(g.status), 409, 'INVALID_GRAPH', 'Invalid completion graph.');
    map.set(g.id, g);
  }
  const root = map.get(goalId);
  assert(root, 404, 'UNAVAILABLE', 'Goal unavailable.');
  const visiting = new Set(),
    seen = new Set(),
    checks = [],
    proof = [];
  const check = (g, kind, ref, ok, detail) => checks.push({
    goalId: g.id,
    kind,
    ref,
    ok,
    detail
  });
  function visit(g, isRoot) {
    assert(!visiting.has(g.id) && !seen.has(g.id), 409, 'INVALID_GRAPH', 'Repeated or cyclic contributor.');
    visiting.add(g.id);
    seen.add(g.id);
    const c = validateConfig(g.configuration);
    assert(g.scope !== 'individual' || c.mode === 'own_key_results', 409, 'INVALID_GRAPH', 'Invalid scope configuration.');
    check(g, 'lifecycle', g.id, isRoot ? g.status === 'active' : g.status === 'completed', isRoot ? 'Goal must remain active.' : 'Selected child must be independently completed.');
    check(g, 'approval', g.id, g.approval === 'approved' && g.approvedVersion === g.version && g.approvalValid === true, 'Exact current definition must be independently approved.');
    check(g, 'alignment', g.id, g.definitionValid === true, 'Definition and alignment must remain valid.');
    check(g, 'pending', g.id, g.pendingWorkClear === true, 'Resolve pending approval, verification or conflicting completion work.');
    if (!isRoot) check(g, 'child_confirmation', g.id, g.completionProofValid === true, 'Child completion confirmation must be trustworthy.');
    proof.push({
      id: g.id,
      ownerId: g.ownerId,
      approvedHash: g.approvedHash,
      status: g.status,
      version: g.version,
      approvalRevision: g.approvalRevision,
      checkInRevision: g.checkInRevision,
      completionRevision: g.completionRevision,
      approvedSubmissionId: g.approvedSubmissionId ?? null,
      confirmedCompletionId: g.confirmedCompletionId ?? null,
      configuration: {
        mode: c.mode,
        ownShareBps: c.ownShareBps,
        childShareBps: c.childShareBps,
        children: [...c.children].sort((a, b) => a.goalId.localeCompare(b.goalId))
      }
    });
    if (c.ownShareBps > 0) {
      assert(g.historyComplete === true && g.historyProvenanceValid === true && Array.isArray(g.keyResults), 409, 'HISTORY_UNAVAILABLE', 'Complete trusted measurement history required.');
      check(g, 'kr_count', g.id, g.keyResults.length > 0, 'At least one contributing own KR is required.');
      const ids = new Set();
      for (const k of [...g.keyResults].sort((a, b) => a.id.localeCompare(b.id))) {
        assert(typeof k.id === 'string' && !ids.has(k.id) && k.goalId === g.id && k.organizationId === organizationId && validDefinition(k) && Array.isArray(k.history), 409, 'INVALID_HISTORY', 'Invalid Key Result history.');
        ids.add(k.id);
        const seq = new Set(),
          recordIds = new Set();
        for (const h of k.history) {
          assert(typeof h.id === 'string' && h.id && !recordIds.has(h.id) && h.goalId === g.id && h.krId === k.id && h.organizationId === organizationId && h.goalVersion === g.version && Number.isSafeInteger(h.sequence) && h.sequence > 0 && !seq.has(h.sequence) && ['pending', 'accepted', 'rejected'].includes(h.status), 409, 'INVALID_HISTORY', 'Invalid measurement history.');
          recordIds.add(h.id);
          seq.add(h.sequence);
          progress(h.actual, k);
        }
        const sorted = [...k.history].sort((a, b) => b.sequence - a.sequence),
          latest = sorted.find(h => h.status !== 'rejected');
        const accepted = latest?.status === 'accepted' && typeof latest.decisionId === 'string' && !!latest.decisionId && latest.decisionValid === true;
        const evidence = !!latest && Array.isArray(latest.evidenceLinks) && latest.evidenceLinks.every(s => typeof s === 'string' && safeEvidenceLink(s)) && (!k.evidenceRequired || latest.evidenceLinks.length > 0);
        const target = !!latest && (k.type === 'increase' ? latest.actual >= k.target : k.type === 'decrease' ? latest.actual <= k.target : latest.actual === 1);
        const noPending = !sorted.some(h => h.status === 'pending');
        check(g, 'kr', k.id, !!(accepted && evidence && target && noPending), !noPending ? 'Resolve pending measurements.' : !accepted ? 'Latest eligible measurement must be independently accepted.' : !evidence ? 'Accepted evidence is unavailable or invalid.' : !target ? 'Actual target has not been reached.' : 'Verified target reached.');
        proof.push({
          goalId: g.id,
          krId: k.id,
          title: k.title,
          payloadHash: latest?.payloadHash ?? null,
          type: k.type,
          baseline: k.baseline,
          target: k.target,
          unit: k.unit,
          evidenceRequired: k.evidenceRequired,
          measurementId: latest?.id ?? null,
          sequence: latest?.sequence ?? null,
          actual: latest?.actual ?? null,
          decisionId: latest?.decisionId ?? null
        });
      }
    }
    for (const ref of [...c.children].sort((a, b) => a.goalId.localeCompare(b.goalId))) {
      const child = map.get(ref.goalId);
      assert(validEdge(g, child) && child.membershipValid === true, 409, 'INVALID_GRAPH', 'Invalid configured child relationship.');
      if (child.status === 'cancelled') {
        check(child, 'cancelled', child.id, false, 'Cancelled contributor retains weight and blocks completion.');
        proof.push({
          id: child.id,
          status: child.status,
          weightBps: ref.weightBps
        });
        continue;
      }
      visit(child, false);
    }
    visiting.delete(g.id);
  }
  visit(root, true);
  return {
    eligible: checks.every(x => x.ok),
    checks,
    proof,
    fingerprint: sha(proof)
  };
}
module.exports = {
  evaluateCompletion
};
