'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict'),
  mongoose = require('mongoose');
require('../src/app');
const storage = require('../src/modules/goals/models/goal-history-event');
const {
  authenticatedFixture
} = require('./fixtures/history-test-context');
test('Stage14 real authenticated MongoDB ledger permissions and uniqueness', {
  skip: !process.env.GOALS_HISTORY_PRIVILEGES_TEST_URI
}, async t => {
  const {
    db
  } = await authenticatedFixture(t, 'GOALS_HISTORY_PRIVILEGES_TEST_URI');
  const id = () => new mongoose.Types.ObjectId();
  const record = {
    goalId: id(),
    planId: id(),
    organizationId: id(),
    sequence: 1,
    eventKey: 'source:one',
    type: 'goal_created',
    category: 'definition',
    occurredAt: new Date(),
    origin: 'live',
    sourceId: 'source',
    sourceKind: 'goal',
    correlationId: 'op'
  };
  const [event] = await storage.HistoryEvent.create([record]);
  await t.test('production storage readiness checks real privileges and unique indexes', async () => assert.equal(await storage.storageReady(), true));
  await t.test('native driver update is denied', async () => assert.rejects(storage.HistoryEvent.collection.updateOne({
    _id: event._id
  }, {
    $set: {
      sequence: 2
    }
  }), {
    code: 13
  }));
  await t.test('native driver delete is denied', async () => assert.rejects(storage.HistoryEvent.collection.deleteOne({
    _id: event._id
  }), {
    code: 13
  }));
  await t.test('native bulk update and collection drop are denied', async () => {
    await assert.rejects(storage.HistoryEvent.collection.bulkWrite([{
      updateOne: {
        filter: {
          _id: event._id
        },
        update: {
          $set: {
            sequence: 2
          }
        }
      }
    }]), {
      code: 13
    });
    await assert.rejects(storage.HistoryEvent.collection.drop(), {
      code: 13
    });
  });
  await t.test('unique sequence and event keys reject duplicates', async () => {
    await assert.rejects(storage.HistoryEvent.create([{
      ...record,
      eventKey: 'other'
    }]), {
      code: 11000
    });
    await assert.rejects(storage.HistoryEvent.create([{
      ...record,
      sequence: 2
    }]), {
      code: 11000
    });
  });
  await t.test('Mongoose mutations refuse before database access', async () => assert.rejects(storage.HistoryEvent.updateOne({
    _id: event._id
  }, {
    $set: {
      reason: 'replace'
    }
  }), /append-only/));
  await t.test('database schema validator rejects malformed native insert', async () => assert.rejects(storage.HistoryEvent.collection.insertOne({
    goalId: record.goalId
  }), {
    code: 121
  }));
  await t.test('operator privileges are rejected by production verifier', async () => {
    const status = await db.admin().command({
      connectionStatus: 1,
      showPrivileges: true
    });
    assert.ok(status.authInfo.authenticatedUsers.length);
    const connection = mongoose.connection;
    const original = connection.db;
    connection.db = db;
    try {
      await assert.rejects(storage.verifyPrivileges(), {
        code: 'HISTORY_STORAGE_UNAVAILABLE'
      });
    } finally {
      connection.db = original;
    }
  });
});
