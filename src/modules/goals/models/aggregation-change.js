'use strict';

const mongoose = require('mongoose');
const {
  Schema
} = mongoose;
const ref = model => ({
  type: Schema.Types.ObjectId,
  ref: model,
  required: true,
  immutable: true
});
const integer = {
  type: Number,
  required: true,
  min: 1,
  validate: Number.isSafeInteger,
  immutable: true
};
const schema = new Schema({
  goalId: ref('Goal'),
  organizationId: ref('Organization'),
  planId: ref('GoalPlan'),
  actorEmployeeId: ref('Employee'),
  actorUserId: ref('User'),
  fromVersion: integer,
  toVersion: integer,
  previous: {
    type: Schema.Types.Mixed,
    required: true,
    immutable: true
  },
  proposed: {
    type: Schema.Types.Mixed,
    required: true,
    immutable: true
  },
  reason: {
    type: String,
    required: true,
    trim: true,
    maxlength: 1000,
    immutable: true
  },
  createdAt: {
    type: Date,
    required: true,
    immutable: true
  }
}, {
  collection: 'goalAggregationChanges',
  versionKey: false,
  autoCreate: false,
  autoIndex: false
});
schema.index({
  goalId: 1,
  toVersion: 1
}, {
  unique: true
});
schema.index({
  organizationId: 1,
  planId: 1,
  createdAt: -1
});
const refuse = () => {
  throw new Error('Aggregation history is insert-only');
};
schema.pre('save', function () {
  if (!this.isNew) refuse();
});
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteMany', 'findOneAndDelete', 'bulkWrite']) schema.pre(op, refuse);
schema.pre('deleteOne', {
  query: true,
  document: true
}, refuse);
const AggregationChange = mongoose.model('GoalAggregationChange', schema);
async function storageReady() {
  try {
    return (await AggregationChange.collection.listIndexes().toArray()).some(i => i.unique && !i.sparse && !i.partialFilterExpression && JSON.stringify(i.key) === JSON.stringify({
      goalId: 1,
      toVersion: 1
    }));
  } catch (e) {
    if (e.code === 26) return false;
    throw e;
  }
}
async function provisionStorage() {
  await AggregationChange.createCollection();
  await AggregationChange.createIndexes();
  if (!(await storageReady())) throw new Error('Aggregation audit index unavailable');
}
module.exports = {
  AggregationChange,
  storageReady,
  provisionStorage
};
