'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { classifyGoal, parseArgs } = require('../scripts/migrate-goal-check-ins');
const id = n => n.toString(16).padStart(24, '0');
const goal = () => ({ creationMode: 'assign', createdByEmployeeId: id(1), version: 1,
  aggregationMode: 'own_key_results', approval: 'not_submitted', status: 'draft',
  approvalRevision: 0, currentSubmissionId: null, approvedSubmissionId: null, approvedVersion: null });
const observation = () => ({ planEditable: true, identityValid: true, hasHistory: false, associationsKnown: true });
test('migration CLI requires explicit URI and organization, defaults to dry run and never uses application env', () => {
  assert.deepEqual(parseArgs(['--uri', 'mongodb://localhost/example', '--organization', id(2)]),
    { uri: 'mongodb://localhost/example', organizationId: id(2), apply: false, provision: false });
  for (const args of [[], ['--apply'], ['--uri', 'mongodb://localhost/x', '--organization', id(2), '--provision'],
    ['--uri', 'mongodb://localhost/x', '--organization', id(2), '--apply', '--apply']]) assert.throws(() => parseArgs(args));
});
test('only explicitly supported unmeasured Goals with valid identity and workflow are initialized', () => {
  assert.equal(classifyGoal(goal(), observation()), 'eligible');
  for (const patch of [{ checkInRevision: 0 }, { checkInRevision: -1 }, { creationMode: undefined }, { approvalRevision: undefined }, { status: 'completed' }])
    assert.notEqual(classifyGoal({ ...goal(), ...patch }, observation()), 'eligible');
  for (const patch of [{ hasHistory: true }, { hasHistory: undefined }, { associationsKnown: false }, { identityValid: false }, { planEditable: false }])
    assert.notEqual(classifyGoal(goal(), { ...observation(), ...patch }), 'eligible');
});
test('migration does not invent status, sequence, approval or progress for measured legacy Goals', () => {
  const g = goal(), o = { ...observation(), hasHistory: true }, before = structuredClone({ g, o });
  assert.equal(classifyGoal(g, o), 'review_history'); assert.deepEqual({ g, o }, before);
});
