'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { classifyGoal, initial, parseArgs } = require('../scripts/migrate-goal-approval');
const Goal = require('../src/modules/goals/models/goal');
const id = n => n.toString(16).padStart(24, '0');
const goal = { _id: id(1), organizationId: id(2), planId: id(3), ownerEmployeeId: id(4), createdByEmployeeId: id(4),
  creationMode: 'assign', aggregationMode: 'own_key_results', version: 4, status: 'draft', approval: 'not_submitted' };
const observation = { planEditable: true, identityValid: true, associationsKnown: true, hasHistory: false, submissionCount: 0 };
test('migration classifies supported clean drafts and does not invent a new content version', () => {
  assert.equal(classifyGoal(goal, observation), 'eligible'); assert.equal('version' in initial(), false);
  assert.deepEqual(initial(), { approvalRevision: 0, currentSubmissionId: null, approvedVersion: null, approvedSubmissionId: null });
});
test('legacy, partial and unverifiable lifecycle/history states require review', () => {
  assert.equal(classifyGoal({ ...goal, creationMode: undefined }, observation), 'review_legacy');
  assert.equal(classifyGoal({ ...goal, approvalRevision: 0 }, observation), 'review_partial_metadata');
  assert.equal(classifyGoal({ ...goal, ...initial() }, observation), 'existing_metadata');
  for (const approval of ['pending', 'approved', 'rejected', 'changes_requested']) assert.equal(classifyGoal({ ...goal, approval }, observation), 'review_workflow_or_lifecycle');
  for (const patch of [{ hasHistory: true }, { hasHistory: null }, { associationsKnown: false }, { submissionCount: 1 }]) {
    assert.equal(classifyGoal(goal, { ...observation, ...patch }), 'review_history');
  }
  assert.equal(classifyGoal(goal, { ...observation, identityValid: false }), 'review_identity');
  assert.equal(classifyGoal(goal, { ...observation, planEditable: false }), 'review_workflow_or_lifecycle');
});
test('Goal schema hydration leaves absent legacy workflow fields unavailable', () => {
  const hydrated = Goal.hydrate(goal);
  for (const field of Object.keys(initial())) assert.equal(hydrated[field], undefined);
  const fresh = new Goal({ ...goal, ...initial(), title: 'Outcome', level: 'individual', createdBy: id(5) });
  assert.equal(fresh.approvalRevision, 0); assert.equal(fresh.approvedVersion, null);
});
test('operator CLI requires explicit target/organization and defaults to dry-run without provisioning', () => {
  const args = ['--uri', 'mongodb://127.0.0.1:27190/migration_test', '--organization', id(2)];
  assert.deepEqual(parseArgs(args), { uri: args[1], organizationId: id(2), apply: false, provision: false });
  assert.equal(parseArgs([...args, '--apply', '--provision']).provision, true);
  for (const invalid of [[], ['--apply'], [...args, '--provision'], [...args, '--unknown'], ['--uri', '--apply']]) assert.throws(() => parseArgs(invalid));
});
