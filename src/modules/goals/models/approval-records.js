'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;
function insertOnly(schema) {
  const refuse = () => { throw new Error('Approval history is insert-only'); };
  schema.pre('save', function () { if (!this.isNew) refuse(); });
  for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteMany', 'findOneAndDelete']) schema.pre(operation, refuse);
  schema.pre('deleteOne', { document: true, query: true }, refuse);
  schema.pre('bulkWrite', refuse);
}
const id = (ref, required = true) => ({ type: Schema.Types.ObjectId, ref, required, immutable: true });
const integer = (minimum = 0) => ({ type: Number, min: minimum, max: Number.MAX_SAFE_INTEGER, validate: Number.isSafeInteger, required: true, immutable: true });
const text = (maximum = 200) => ({ type: String, required: true, maxlength: maximum, immutable: true });
const key = new Schema({ id: id('KeyResult'), title: text(160), type: { ...text(), enum: ['increase', 'decrease', 'milestone'] },
  baseline: { type: Number, required: true }, target: { type: Number, required: true }, unit: text(40), evidenceRequired: { type: Boolean, required: true } }, { _id: false });
const definition = new Schema({ planId: id('GoalPlan'), parentId: id('Goal', false), title: text(200),
  description: { type: String, maxlength: 2000, default: '' }, planTitle: text(), scope: { ...text(), enum: ['organization', 'department', 'team', 'individual'] },
  ownerName: text(), alignmentLabel: text(1000), aggregationMode: { ...text(), enum: ['own_key_results', 'children_only', 'blended'] },
  snapshotVersion: { type: Number, enum: [2] }, aggregationConfig: { type: Schema.Types.Mixed },
  keyResults: { type: [key], required: true, validate: function(value) { return this.aggregationMode === 'children_only' || value.length > 0; } } }, { _id: false });
const options = collection => ({ collection, versionKey: false, autoCreate: false, autoIndex: false });
const submission = new Schema({
  goalId: id('Goal'), organizationId: id('Organization'), planId: id('GoalPlan'), version: integer(1), approvalRevision: integer(1),
  ownerEmployeeId: id('Employee'), submittedByEmployeeId: id('Employee'), submittedByUserId: id('User'), submittedByName: text(),
  approverEmployeeId: id('Employee'), approverName: text(), approverSource: { ...text(), enum: ['reporting_relationship'] },
  submittedAt: { type: Date, required: true, immutable: true }, contentHash: text(64),
  snapshot: { type: definition, required: true, immutable: true },
}, options('goalApprovalSubmissions'));
submission.index({ organizationId: 1, ownerEmployeeId: 1, submittedAt: -1 });
submission.index({ organizationId: 1, approverEmployeeId: 1, submittedAt: -1 });
const decision = new Schema({
  submissionId: id('GoalApprovalSubmission'), goalId: id('Goal'), organizationId: id('Organization'),
  actorEmployeeId: id('Employee'), actorUserId: id('User'), version: integer(1), approvalRevision: integer(1),
  status: { ...text(), enum: ['approved', 'changes_requested', 'rejected', 'withdrawn'] },
  reason: { type: String, default: null, maxlength: 1000, immutable: true }, decidedAt: { type: Date, required: true, immutable: true },
}, options('goalApprovalDecisions'));
decision.index({ submissionId: 1 }, { unique: true });
decision.index({ organizationId: 1, goalId: 1, decidedAt: -1 });
const activation = new Schema({
  goalId: id('Goal'), organizationId: id('Organization'), submissionId: id('GoalApprovalSubmission'),
  actorEmployeeId: id('Employee'), actorUserId: id('User'), version: integer(1), approvalRevision: integer(1),
  activatedAt: { type: Date, required: true, immutable: true },
}, options('goalActivationEvents'));
activation.index({ goalId: 1, version: 1 }, { unique: true });
for (const schema of [submission, decision, activation]) insertOnly(schema);
const records = {
  Submission: mongoose.model('GoalApprovalSubmission', submission),
  Decision: mongoose.model('GoalApprovalDecision', decision),
  Activation: mongoose.model('GoalActivationEvent', activation),
};
async function storageReady() {
  try {
    const submissions = await records.Submission.collection.listIndexes().toArray();
    const decisions = await records.Decision.collection.listIndexes().toArray();
    const activations = await records.Activation.collection.listIndexes().toArray();
    // Missing identity uniqueness permits concurrent ambiguous mappings even if a
    // snapshot currently sees one account. Check existing indexes; never build them here.
    const users = await require('../../auth/models/usermodel').collection.listIndexes().toArray();
    const employees = await require('../../auth/models/employee').collection.listIndexes().toArray();
    const exact = (index, keys) => index.unique === true && index.sparse !== true && !index.partialFilterExpression
      && JSON.stringify(index.key) === JSON.stringify(keys);
    return submissions.some(index => Object.keys(index.key).length === 1 && index.key._id === 1) && decisions.some(index => exact(index, { submissionId: 1 }))
      && activations.some(index => exact(index, { goalId: 1, version: 1 }))
      && users.some(index => index.unique === true && !index.partialFilterExpression && Object.keys(index.key).length === 1 && index.key.employee === 1)
      && employees.some(index => index.unique === true && !index.partialFilterExpression && Object.keys(index.key).length === 1 && index.key.user === 1);
  } catch (error) { if (error.code === 26) return false; throw error; }
}
async function provisionStorage() {
  for (const Model of Object.values(records)) { await Model.createCollection(); await Model.createIndexes(); }
  if (!await storageReady()) throw new Error('Approval history unique indexes are unavailable');
}
module.exports = { ...records, storageReady, provisionStorage };
