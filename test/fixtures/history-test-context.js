'use strict';

// Explicit isolation for older suites: unit doubles do not model Mongo transactions;
// old integration fixtures run under an operator account. New Stage14 suites use
// the production verifier with a restricted authenticated database account.
const storage = require('../../src/modules/goals/models/goal-history-event');
const Goal = require('../../src/modules/goals/models/goal');
function mockHistory(t) {
  const w = require('../../src/modules/goals/services/history-writer');
  for (const k of ['begin', 'finish']) t.mock.method(w, k, async () => {});
  t.mock.method(w, 'cancel', () => {});
}
async function install(t) {
  await storage.provisionStorage();
  t.after(async () => {
    if (require('mongoose').connection.readyState === 1) await storage.HistoryEvent.collection.deleteMany({});
  });
  const create = Goal.create.bind(Goal);
  function attach(ctx) {
    ctx.mock.method(storage, 'verifyPrivileges', async () => true);
    ctx.mock.method(Goal, 'create', async (...args) => {
      const seed = d => {
        if (d && typeof d === 'object' && !Object.hasOwn(d, 'historySequence')) Object.assign(d, {
          historySequence: 0,
          historyCoverage: 'unknown',
          historyInitializedAt: new Date()
        });
        return d;
      };
      if (Array.isArray(args[0])) args[0].forEach(seed);else seed(args[0]);
      return create(...args);
    });
  }
  attach(t);
  t.beforeEach(child => attach(child));
}
module.exports = {
  mockHistory,
  install
};
async function authenticatedFixture(t, envName) {
  const mongoose = require('mongoose'),
    {
      MongoClient
    } = mongoose.mongo,
    crypto = require('crypto');
  const uri = process.env[envName];
  if (!uri) throw Error('Explicit isolated authenticated *_test operator URI required');
  const parsed = new URL(uri),
    dbName = parsed.pathname.slice(1);
  require('node:assert/strict').match(dbName, /^stage14_[a-z_]+_test$/);
  const operator = new MongoClient(uri);
  await operator.connect();
  const db = operator.db(dbName);
  const existing = await db.listCollections().toArray();
  for (const c of existing) if (await db.collection(c.name).countDocuments()) throw Error('Refusing nonempty test database');
  await mongoose.connect(uri, {
    autoCreate: false,
    autoIndex: false
  });
  for (const Model of Object.values(mongoose.models)) {
    await Model.createCollection();
    await Model.createIndexes();
  }
  await storage.provisionStorage();
  const role = 'historyApplication',
    username = 'stage14App',
    password = crypto.randomBytes(24).toString('hex');
  const resources = (await db.listCollections().toArray()).map(c => ({
    resource: {
      db: dbName,
      collection: c.name
    },
    actions: c.name === storage.HistoryEvent.collection.name ? ['find', 'insert', 'listIndexes'] : ['find', 'insert', 'update', 'remove', 'listIndexes']
  }));
  resources.push({
    resource: {
      db: dbName,
      collection: ''
    },
    actions: ['listCollections']
  });
  try {
    await db.command({
      dropUser: username
    });
  } catch (e) {
    if (e.code !== 11) throw e;
  }
  try {
    await db.command({
      dropRole: role
    });
  } catch (e) {
    if (e.code !== 31) throw e;
  }
  await db.command({
    createRole: role,
    privileges: resources,
    roles: []
  });
  await db.command({
    createUser: username,
    pwd: password,
    roles: [{
      role,
      db: dbName
    }]
  });
  await mongoose.disconnect();
  parsed.username = username;
  parsed.password = password;
  parsed.searchParams.set('authSource', dbName);
  await mongoose.connect(parsed.toString(), {
    autoIndex: false,
    autoCreate: false
  });
  t.after(async () => {
    await mongoose.disconnect();
    for (const c of await db.listCollections().toArray()) await db.collection(c.name).deleteMany({});
    await db.command({
      dropUser: username
    });
    await db.command({
      dropRole: role
    });
    await operator.close();
  });
  await storage.storageReady();
  return {
    operator,
    db
  };
}
module.exports.authenticatedFixture = authenticatedFixture;

// Optional explicit preload for the unchanged Stage08 integration suite:
// node --require ./test/fixtures/history-test-context.js --test ...
if (process.argv.some(arg => require('path').basename(arg) === 'my-goals.integration.test.js')) {
  const mongoose = require('mongoose'),
    test = require('node:test'),
    connect = mongoose.connect.bind(mongoose);
  mongoose.connect = async (...args) => {
    const result = await connect(...args);
    await install({
      mock: test.mock,
      beforeEach: () => {},
      after: test.after
    });
    return result;
  };
}
