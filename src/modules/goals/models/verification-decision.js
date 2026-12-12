'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;
const id = ref => ({ type: Schema.Types.ObjectId, ref, required: true, immutable: true });
const integer = min => ({ type: Number, required: true, min, max: Number.MAX_SAFE_INTEGER, validate: Number.isSafeInteger, immutable: true });
const schema = new Schema({
  checkInId: id('GoalCheckIn'), goalId: id('Goal'), keyResultId: id('KeyResult'), planId: id('GoalPlan'),
  organizationId: id('Organization'), ownerEmployeeId: id('Employee'), actorEmployeeId: id('Employee'),
  actorUserId: id('User'), verifierEmployeeId: id('Employee'), verifierUserId: id('User'),
  verifierName: { type: String, required: true, maxlength: 200, immutable: true },
  decision: { type: String, required: true, enum: ['accepted', 'rejected'], immutable: true },
  reason: { type: String, maxlength: 1000, immutable: true, validate: function (value) { return this.decision !== 'rejected' || !!value?.trim(); } },
  goalVersion: integer(1), sequence: integer(1), checkInRevision: integer(1),
  decidedAt: { type: Date, required: true, immutable: true },
  payloadHash: { type: String, required: true, match: /^[a-f0-9]{64}$/, immutable: true },
}, { collection: 'goalVerificationDecisions', versionKey: false, autoIndex: false, autoCreate: false });
schema.index({ checkInId: 1 }, { unique: true });
schema.index({ organizationId: 1, goalId: 1 });
schema.index({ organizationId: 1, verifierEmployeeId: 1, decidedAt: -1 });
const refuse = () => { throw new Error('Verification decisions are insert-only'); };
schema.pre('save', function () { if (!this.isNew) refuse(); });
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteMany', 'findOneAndDelete', 'bulkWrite']) schema.pre(operation, refuse);
schema.pre('deleteOne', { document: true, query: true }, refuse);
const VerificationDecision = mongoose.model('GoalVerificationDecision', schema);
async function storageReady() {
  try {
    const indexes = await VerificationDecision.collection.listIndexes().toArray();
    return indexes.some(i => i.unique === true && !i.sparse && !i.partialFilterExpression && JSON.stringify(i.key) === JSON.stringify({ checkInId: 1 }));
  } catch (error) { if (error.code === 26) return false; throw error; }
}
async function provisionStorage() {
  await VerificationDecision.createCollection(); await VerificationDecision.createIndexes();
  if (!await storageReady()) throw new Error('Unique verification decision index unavailable');
}
module.exports = { VerificationDecision, storageReady, provisionStorage };
