'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { classify, parseArgs } = require('../scripts/migrate-goal-verification');
test('verification migration requires explicit target and defaults to dry run', () => {
  assert.equal(parseArgs(['--uri', 'mongodb://localhost/example', '--organization', '000000000000000000000001']).apply, false);
  for (const args of [[], ['--apply'], ['--uri', 'mongodb://localhost/x', '--organization', '000000000000000000000001', '--provision']])
    assert.throws(() => parseArgs(args));
});
test('ambiguous or legacy history never receives invented accepted provenance', () => {
  assert.equal(classify(null), 'review_history'); assert.equal(classify({ historyComplete: false }), 'review_history');
});
test('importing migration does not connect or enable model auto-provisioning', () => {
  const mongoose = require('mongoose');
  const { VerificationDecision } = require('../src/modules/goals/models/verification-decision');
  assert.equal(mongoose.connection.readyState, 0); assert.equal(VerificationDecision.schema.options.autoCreate, false);
  assert.equal(VerificationDecision.schema.options.autoIndex, false);
});
