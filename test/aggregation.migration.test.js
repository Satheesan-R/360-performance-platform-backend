'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict');
const {
  classify,
  parseArgs,
  runMigration
} = require('../scripts/migrate-goal-aggregation');
const {
  ownConfig
} = require('../src/modules/goals/services/aggregation-engine');
const {
  AggregationChange
} = require('../src/modules/goals/models/aggregation-change');
const Goal = require('../src/modules/goals/models/goal'),
  mongoose = require('mongoose');
const id = () => new mongoose.Types.ObjectId();
const raw = () => ({
  creationMode: 'assign',
  createdByEmployeeId: id(),
  version: 1,
  aggregationMode: 'own_key_results',
  status: 'draft',
  approval: 'not_submitted',
  approvalRevision: 0,
  checkInRevision: 0,
  currentSubmissionId: null,
  approvedSubmissionId: null,
  approvedVersion: null
});
test('aggregation migration is explicit and dry-run by default', () => {
  const args = parseArgs(['--uri', 'mongodb://127.0.0.1/a_test', '--organization', String(id())]);
  assert.equal(args.apply, false);
});
test('legacy missing metadata is reviewed rather than defaulted', () => {
  assert.equal(classify({}, {
    status: 'active'
  }), 'review_frozen_or_historical');
  assert.equal(classify({
    ...raw(),
    createdByEmployeeId: undefined
  }, {
    status: 'active'
  }), 'review_metadata');
  const hydrated = Goal.hydrate({
    _id: id(),
    aggregationMode: 'own_key_results'
  });
  assert.equal(hydrated.aggregationConfig, undefined);
  assert.equal(hydrated.verificationIncomplete, undefined);
});
test('only recognized mutable own-KR records are migration candidates', () => {
  assert.equal(classify(raw(), {
    status: 'active'
  }), 'candidate');
  for (const status of ['closed', 'archived']) assert.equal(classify(raw(), {
    status
  }), 'review_frozen_or_historical');
  assert.equal(classify({
    ...raw(),
    status: 'completed'
  }, {
    status: 'active'
  }), 'review_frozen_or_historical');
  assert.equal(classify({
    ...raw(),
    aggregationMode: 'blended'
  }, {
    status: 'active'
  }), 'review_metadata');
});
test('existing and invalid explicit configuration are distinguished', () => {
  assert.equal(classify({
    ...raw(),
    aggregationConfig: ownConfig()
  }), 'existing_metadata');
  assert.equal(classify({
    ...raw(),
    aggregationConfig: {
      ...ownConfig(),
      ownShareBps: 99
    }
  }), 'review_configuration');
});
test('migration rejects implicit organization or provisioning in dry-run', async () => {
  await assert.rejects(runMigration(), {
    code: 'INVALID_INPUT'
  });
  await assert.rejects(runMigration({
    organizationId: String(id()),
    provision: true
  }), {
    code: 'INVALID_INPUT'
  });
});
test('aggregation change records are insert-only through model operations', async () => {
  for (const op of [() => AggregationChange.updateOne({}, {}), () => AggregationChange.deleteMany({}), () => AggregationChange.bulkWrite([]), () => AggregationChange.findOneAndDelete({})]) await assert.rejects(op(), /insert-only/);
});
