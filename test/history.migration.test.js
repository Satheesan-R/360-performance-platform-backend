'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose');
require('../src/app');
const {
  authenticatedFixture
} = require('./fixtures/history-test-context');
const {
  runMigration
} = require('../scripts/migrate-goal-history');
const Goal = require('../src/modules/goals/models/goal'),
  Plan = require('../src/modules/goals/models/goalplan'),
  storage = require('../src/modules/goals/models/goal-history-event');
test('Stage14 real legacy migration is deterministic, explicit and timestamp preserving', {
  skip: !process.env.GOALS_HISTORY_MIGRATION_TEST_URI
}, async t => {
  await authenticatedFixture(t, 'GOALS_HISTORY_MIGRATION_TEST_URI');
  const id = () => new mongoose.Types.ObjectId(),
    org = id(),
    user = id();
  const plan = await Plan.create({
    organizationId: org,
    name: 'Legacy closed',
    startDate: '2020-01-01',
    endDate: '2020-12-31',
    status: 'closed',
    createdBy: user
  });
  const date = new Date('2020-02-01');
  const g = {
    _id: id(),
    organizationId: org,
    planId: plan._id,
    title: 'Legacy result',
    level: 'individual',
    ownerEmployeeId: id(),
    createdBy: user,
    status: 'completed',
    createdAt: date,
    updatedAt: date
  };
  await Goal.collection.insertOne(g);
  const beforePlan = await Plan.collection.findOne({
    _id: plan._id
  });
  const dry = await runMigration({
    goalId: g._id
  });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(await Plan.collection.findOne({
    _id: plan._id
  }), beforePlan);
  assert.equal(await storage.HistoryEvent.countDocuments(), 0);
  assert.equal((await Goal.findById(g._id).lean()).historySequence, undefined);
  const applied = await runMigration({
    goalId: g._id,
    dryRun: false
  });
  assert.equal(applied.coverage, 'partial');
  assert.equal(applied.manifest, dry.manifest);
  const current = await Goal.findById(g._id).lean();
  assert.equal(+current.updatedAt, +date);
  assert.equal(current.status, 'completed');
  const events = await storage.HistoryEvent.find({
    goalId: g._id
  }).lean();
  assert.deepEqual(events.map(e => e.type), ['goal_created']);
  assert.equal(events[0].actorEmployeeId, null);
  assert.equal(events[0].actorName, null);
  assert.equal(events[0].definition, null);
  assert.equal(events[0].progress.after.reported, null);
  assert.equal((await runMigration({
    goalId: g._id,
    dryRun: false
  })).alreadyInitialized, true);
  assert.equal(await storage.HistoryEvent.countDocuments(), 1);
  await Goal.collection.insertOne({
    ...g,
    _id: id(),
    createdAt: undefined
  });
  const missing = await Goal.findOne({
    historyInitializedAt: {
      $exists: false
    }
  }).lean();
  const result = await runMigration({
    goalId: missing._id,
    dryRun: false
  });
  assert.equal(result.coverage, 'unknown');
  assert.equal(result.events, 0);
});
