'use strict';

const mongoose = require('mongoose'),
  {
    TYPES,
    assert
  } = require('../services/history-domain');
const {
  Schema
} = mongoose;
const id = {
  type: Schema.Types.ObjectId,
  required: true,
  immutable: true
};
const schema = new Schema({
  goalId: id,
  planId: id,
  organizationId: id,
  sequence: {
    type: Number,
    required: true,
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
    validate: Number.isSafeInteger,
    immutable: true
  },
  eventKey: {
    type: String,
    required: true,
    maxlength: 300,
    immutable: true
  },
  type: {
    type: String,
    enum: Object.keys(TYPES),
    required: true,
    immutable: true
  },
  category: {
    type: String,
    enum: [...new Set(Object.values(TYPES))],
    required: true,
    immutable: true
  },
  occurredAt: {
    type: Date,
    required: true,
    immutable: true
  },
  origin: {
    type: String,
    enum: ['live', 'legacy'],
    required: true,
    immutable: true
  },
  actorEmployeeId: {
    type: Schema.Types.ObjectId,
    immutable: true,
    default: null
  },
  actorUserId: {
    type: Schema.Types.ObjectId,
    immutable: true,
    default: null
  },
  actorName: {
    type: String,
    maxlength: 200,
    immutable: true,
    default: null
  },
  sourceId: {
    type: String,
    required: true,
    immutable: true
  },
  sourceKind: {
    type: String,
    required: true,
    immutable: true
  },
  correlationId: {
    type: String,
    required: true,
    immutable: true
  },
  version: Number,
  approvalRevision: Number,
  checkInRevision: Number,
  completionRevision: Number,
  reason: {
    type: String,
    maxlength: 2000
  },
  measurement: Schema.Types.Mixed,
  workflow: Schema.Types.Mixed,
  aggregation: Schema.Types.Mixed,
  progress: Schema.Types.Mixed,
  evidenceLinks: {
    type: [String],
    default: []
  },
  participants: {
    type: [Schema.Types.ObjectId],
    default: []
  },
  contributorIds: {
    type: [Schema.Types.ObjectId],
    default: []
  },
  definition: Schema.Types.Mixed,
  provenance: Schema.Types.Mixed
}, {
  collection: 'goalHistoryEvents',
  versionKey: false,
  autoCreate: false,
  autoIndex: false,
  strict: 'throw'
});
schema.index({
  goalId: 1,
  sequence: 1
}, {
  unique: true
});
schema.index({
  goalId: 1,
  eventKey: 1
}, {
  unique: true
});
schema.index({
  organizationId: 1,
  planId: 1,
  goalId: 1,
  sequence: -1
});
const refuse = () => {
  throw Error('Goal history is append-only');
};
schema.pre('save', function () {
  if (!this.isNew) refuse();
});
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteMany', 'findOneAndDelete', 'bulkWrite']) schema.pre(op, refuse);
schema.pre('deleteOne', {
  document: true,
  query: true
}, refuse);
const HistoryEvent = mongoose.model('GoalHistoryEvent', schema);
const validator = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['goalId', 'planId', 'organizationId', 'sequence', 'eventKey', 'type', 'category', 'occurredAt', 'sourceId', 'sourceKind', 'correlationId', 'origin'],
    properties: {
      goalId: {
        bsonType: 'objectId'
      },
      planId: {
        bsonType: 'objectId'
      },
      organizationId: {
        bsonType: 'objectId'
      },
      sequence: {
        bsonType: ['int', 'long', 'double'],
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER
      },
      type: {
        enum: Object.keys(TYPES)
      },
      occurredAt: {
        bsonType: 'date'
      },
      origin: {
        enum: ['live', 'legacy']
      }
    }
  }
};
async function verifyPrivileges() {
  const db = mongoose.connection.db;
  const status = await db.admin().command({
    connectionStatus: 1,
    showPrivileges: true
  });
  const info = status.authInfo;
  assert(info?.authenticatedUsers?.length > 0, 503, 'HISTORY_STORAGE_UNAVAILABLE', 'Authenticated least-privilege history storage required');
  let find = false,
    insert = false;
  const allowed = new Set(['find', 'insert', 'listIndexes', 'listCollections', 'collStats', 'dbStats']);
  for (const p of info.authenticatedUserPrivileges || []) {
    const r = p.resource || {},
      applies = r.anyResource === true || r.cluster !== true && (r.db === '' || r.db === db.databaseName) && (r.collection === '' || r.collection === HistoryEvent.collection.name);
    if (!applies) continue;
    for (const a of p.actions || []) {
      assert(allowed.has(a), 503, 'HISTORY_STORAGE_UNAVAILABLE', 'History database account has mutation or administration privileges');
      if (a === 'find') find = true;
      if (a === 'insert') insert = true;
    }
  }
  assert(find && insert, 503, 'HISTORY_STORAGE_UNAVAILABLE', 'History find and insert privileges required');
  return true;
}
async function storageReady() {
  await module.exports.verifyPrivileges();
  const indexes = await HistoryEvent.collection.listIndexes().toArray();
  for (const keys of [{
    goalId: 1,
    sequence: 1
  }, {
    goalId: 1,
    eventKey: 1
  }]) assert(indexes.some(i => i.unique === true && !i.sparse && !i.partialFilterExpression && JSON.stringify(i.key) === JSON.stringify(keys)), 503, 'HISTORY_STORAGE_UNAVAILABLE', 'History unique indexes unavailable');
  const meta = (await mongoose.connection.db.listCollections({
    name: HistoryEvent.collection.name
  }).toArray())[0];
  assert(meta?.options?.validationLevel !== 'off' && JSON.stringify(meta?.options?.validator) === JSON.stringify(validator), 503, 'HISTORY_STORAGE_UNAVAILABLE', 'History storage validator unavailable');
  return true;
}
async function provisionStorage() {
  const db = mongoose.connection.db,
    n = HistoryEvent.collection.name;
  if (!(await db.listCollections({
    name: n
  }).toArray()).length) await db.createCollection(n, {
    validator,
    validationLevel: 'strict',
    validationAction: 'error'
  });else await db.command({
    collMod: n,
    validator,
    validationLevel: 'strict',
    validationAction: 'error'
  });
  await HistoryEvent.createIndexes();
}
module.exports = {
  HistoryEvent,
  storageReady,
  verifyPrivileges,
  provisionStorage,
  validator
};
