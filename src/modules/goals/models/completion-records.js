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
const integer = min => ({
  type: Number,
  required: true,
  min,
  max: Number.MAX_SAFE_INTEGER,
  validate: Number.isSafeInteger,
  immutable: true
});
const text = (max = 200) => ({
  type: String,
  required: true,
  maxlength: max,
  immutable: true
});
const date = {
  type: Date,
  required: true,
  immutable: true
};
const options = collection => ({
  collection,
  versionKey: false,
  autoCreate: false,
  autoIndex: false
});
const request = new Schema({
  goalId: ref('Goal'),
  planId: ref('GoalPlan'),
  organizationId: ref('Organization'),
  ownerEmployeeId: ref('Employee'),
  ownerUserId: ref('User'),
  requestedByEmployeeId: ref('Employee'),
  requestedByUserId: ref('User'),
  approverEmployeeId: ref('Employee'),
  approverUserId: ref('User'),
  approverSource: {
    ...text(),
    enum: ['reporting_relationship']
  },
  goalTitle: text(),
  planTitle: text(),
  ownerName: text(),
  approverName: text(),
  goalVersion: integer(1),
  approvalRevision: integer(0),
  checkInRevision: integer(0),
  completionRevision: integer(1),
  reason: {
    type: String,
    default: '',
    maxlength: 1000,
    immutable: true
  },
  requestedAt: date,
  snapshot: {
    type: [Schema.Types.Mixed],
    required: true,
    immutable: true,
    validate: x => x.length > 0
  },
  fingerprint: {
    ...text(64),
    match: /^[a-f0-9]{64}$/
  }
}, options('goalCompletionRequests'));
request.index({
  goalId: 1,
  completionRevision: 1
}, {
  unique: true
});
request.index({
  organizationId: 1,
  ownerEmployeeId: 1,
  requestedAt: -1
});
request.index({
  organizationId: 1,
  approverEmployeeId: 1,
  requestedAt: -1
});
request.index({
  organizationId: 1,
  planId: 1
});
const decision = new Schema({
  requestId: ref('GoalCompletionRequest'),
  goalId: ref('Goal'),
  planId: ref('GoalPlan'),
  organizationId: ref('Organization'),
  actorEmployeeId: ref('Employee'),
  actorUserId: ref('User'),
  goalVersion: integer(1),
  currentVersion: integer(1),
  approvalRevision: integer(0),
  checkInRevision: integer(0),
  completionRevision: integer(1),
  decision: {
    ...text(),
    enum: ['confirmed', 'rejected']
  },
  reason: {
    type: String,
    default: '',
    maxlength: 1000,
    immutable: true,
    validate: function (v) {
      return this.decision !== 'rejected' || !!v?.trim();
    }
  },
  decidedAt: date
}, options('goalCompletionDecisions'));
decision.index({
  requestId: 1
}, {
  unique: true
});
decision.index({
  organizationId: 1,
  goalId: 1
});
const event = new Schema({
  requestId: ref('GoalCompletionRequest'),
  goalId: ref('Goal'),
  planId: ref('GoalPlan'),
  organizationId: ref('Organization'),
  actorEmployeeId: ref('Employee'),
  actorUserId: ref('User'),
  goalVersion: integer(1),
  currentVersion: integer(1),
  approvalRevision: integer(0),
  checkInRevision: integer(0),
  completionRevision: integer(1),
  type: {
    ...text(),
    enum: ['completion_requested', 'completion_confirmed', 'completion_rejected']
  },
  reason: {
    type: String,
    default: '',
    maxlength: 1000,
    immutable: true
  },
  createdAt: date
}, options('goalCompletionEvents'));
event.index({
  goalId: 1,
  completionRevision: 1
}, {
  unique: true
});
event.index({
  organizationId: 1,
  requestId: 1
});
for (const schema of [request, decision, event]) {
  const refuse = () => {
    throw new Error('Completion history is insert-only');
  };
  schema.pre('save', function () {
    if (!this.isNew) refuse();
  });
  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteMany', 'findOneAndDelete', 'bulkWrite']) schema.pre(op, refuse);
  schema.pre('deleteOne', {
    document: true,
    query: true
  }, refuse);
}
const records = {
  CompletionRequest: mongoose.model('GoalCompletionRequest', request),
  CompletionDecision: mongoose.model('GoalCompletionDecision', decision),
  CompletionEvent: mongoose.model('GoalCompletionEvent', event)
};
async function storageReady() {
  try {
    for (const [Model, key] of [[records.CompletionRequest, {
      goalId: 1,
      completionRevision: 1
    }], [records.CompletionDecision, {
      requestId: 1
    }], [records.CompletionEvent, {
      goalId: 1,
      completionRevision: 1
    }]]) {
      const indexes = await Model.collection.listIndexes().toArray();
      if (!indexes.some(i => i.unique && !i.sparse && !i.partialFilterExpression && JSON.stringify(i.key) === JSON.stringify(key))) return false;
    }
    return true;
  } catch (e) {
    if (e.code === 26) return false;
    throw e;
  }
}
async function provisionStorage() {
  for (const Model of Object.values(records)) {
    await Model.createCollection();
    await Model.createIndexes();
  }
  if (!(await storageReady())) throw Error('Completion indexes unavailable');
}
module.exports = {
  ...records,
  storageReady,
  provisionStorage
};
