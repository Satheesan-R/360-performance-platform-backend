const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, immutable: true },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: 'GoalPlan', required: true, immutable: true },
  goalId: { type: mongoose.Schema.Types.ObjectId, ref: 'Goal', required: true, immutable: true },
  keyResultId: { type: mongoose.Schema.Types.ObjectId, ref: 'KeyResult', required: true, immutable: true },
  previousValue: { type: Number, required: true, immutable: true },
  value: { type: Number, required: true, immutable: true },
  note: { type: String, default: '', maxlength: 2000, immutable: true },
  sequence: { type: Number, required: true, immutable: true, min: 1, max: Number.MAX_SAFE_INTEGER, validate: Number.isSafeInteger },
  // No defaults or inferred acceptance for historical records.
  ownerEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', immutable: true },
  actorEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', immutable: true },
  actorName: { type: String, maxlength: 200, immutable: true },
  goalVersion: { type: Number, min: 1, max: Number.MAX_SAFE_INTEGER, validate: Number.isSafeInteger, immutable: true },
  evidenceLinks: { type: [String], default: undefined, immutable: true },
  correctsId: { type: mongoose.Schema.Types.ObjectId, ref: 'GoalCheckIn', immutable: true },
  status: { type: String, enum: ['pending', 'accepted', 'rejected'] },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
}, { timestamps: { createdAt: true, updatedAt: false }, collection: 'goalCheckIns' });

schema.index({ keyResultId: 1, sequence: 1 }, { unique: true });
schema.index({ organizationId: 1, goalId: 1 });
const authorizedTransitions = new WeakSet();
const refuse = () => { throw new Error('Check-in history is insert-only'); };
schema.pre('save', function () { if (!this.isNew) refuse(); });
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'bulkWrite']) schema.pre(operation, function () {
  if (operation !== 'updateOne' || !authorizedTransitions.delete(this)) refuse();
});
schema.statics.transitionPending = async function (filter, decision, session) {
  const fields = ['_id', 'goalId', 'keyResultId', 'organizationId', 'planId', 'sequence', 'goalVersion', 'status'];
  if (session?.inTransaction?.() !== true || !['accepted', 'rejected'].includes(decision)
    || Object.keys(filter).length !== fields.length || !fields.every(f => Object.hasOwn(filter, f)) || filter.status !== 'pending'
    || !fields.filter(f => !['sequence', 'goalVersion', 'status'].includes(f)).every(f => mongoose.isObjectIdOrHexString(filter[f]))
    || !Number.isSafeInteger(filter.sequence) || filter.sequence < 1 || !Number.isSafeInteger(filter.goalVersion) || filter.goalVersion < 1) refuse();
  const query = this.updateOne(filter, { $set: { status: decision } }, { session, runValidators: true });
  authorizedTransitions.add(query);
  return query;
};
module.exports = mongoose.model('GoalCheckIn', schema);
