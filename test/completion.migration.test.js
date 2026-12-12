'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose');
const {
  classify,
  runMigration,
  parseArgs
} = require('../scripts/migrate-goal-completion');
const {
  metadataReady
} = require('../src/modules/goals/services/completion-context');
const records = require('../src/modules/goals/models/completion-records');
const Goal = require('../src/modules/goals/models/goal');
const id = () => new mongoose.Types.ObjectId();
const raw = () => ({
  creationMode: 'assign',
  createdByEmployeeId: id(),
  version: 1,
  status: 'active',
  approval: 'approved',
  aggregationMode: 'own_key_results',
  approvalRevision: 3,
  checkInRevision: 0,
  currentSubmissionId: null,
  approvedSubmissionId: id(),
  approvedVersion: 1
});
test('completion migration requires explicit target and defaults to dry-run', () => {
  assert.equal(parseArgs(['--uri', 'mongodb://127.0.0.1/isolated_test', '--organization', String(id())]).apply, false);
  assert.throws(() => parseArgs([]), {
    code: 'INVALID_INPUT'
  });
});
test('legacy completed Goals never acquire inferred independent completion', () => {
  const r = {
    ...raw(),
    status: 'completed'
  };
  assert.equal(classify(r, {
    status: 'active'
  }), 'review_frozen_or_historical');
  const hydrated = Goal.hydrate({
    _id: id(),
    status: 'completed'
  });
  for (const f of ['completionRevision', 'currentCompletionRequestId', 'confirmedCompletionId', 'completedAt']) assert.equal(hydrated[f], undefined);
  assert.equal(metadataReady(hydrated.toObject()), false);
});
test('only compatible mutable Goals are migration candidates', () => {
  assert.equal(classify(raw(), {
    status: 'active'
  }), 'candidate');
  assert.equal(classify({
    ...raw(),
    status: 'cancelled'
  }, {
    status: 'active'
  }), 'review_frozen_or_historical');
  assert.equal(classify(raw(), {
    status: 'closed'
  }), 'review_frozen_or_historical');
  assert.equal(classify({
    ...raw(),
    version: undefined
  }, {
    status: 'active'
  }), 'review_metadata');
});
test('partial completion fields require review rather than invented defaults', () => {
  assert.equal(classify({
    ...raw(),
    completionRevision: 0
  }, {
    status: 'active'
  }), 'review_partial_metadata');
  const complete = {
    ...raw(),
    completionRevision: 0,
    currentCompletionRequestId: null,
    confirmedCompletionId: null,
    completedAt: null
  };
  assert.equal(classify(complete, {
    status: 'active'
  }), 'existing_metadata');
  assert.equal(classify({
    ...complete,
    completedAt: new Date()
  }, {
    status: 'active'
  }), 'review_partial_metadata');
});
test('provisioning requires explicit apply and an organization', async () => {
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
test('all completion history models reject mutable model operations', async () => {
  for (const Model of [records.CompletionRequest, records.CompletionDecision, records.CompletionEvent]) for (const op of [() => Model.updateOne({}, {}), () => Model.deleteMany({}), () => Model.bulkWrite([]), () => Model.findOneAndDelete({})]) await assert.rejects(op(), /insert-only/);
});
