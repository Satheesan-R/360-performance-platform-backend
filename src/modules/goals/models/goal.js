const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, immutable: true },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: 'GoalPlan', required: true, immutable: true },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  description: { type: String, default: '', maxlength: 2000 },
  level: { type: String, enum: ['organization', 'department', 'team', 'individual'], required: true, immutable: true },
  ownerEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, immutable: true },
  teamId: { type: mongoose.Schema.Types.ObjectId, ref: 'Team', default: null, immutable: true },
  departmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Department', immutable: true },
  parentGoalId: { type: mongoose.Schema.Types.ObjectId, ref: 'Goal', default: null, immutable: true },
  status: { type: String, enum: ['draft', 'active', 'completed', 'cancelled'], default: 'draft' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  // No defaults on Stage 05 metadata: legacy records retain unavailable values.
  createdByEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', immutable: true },
  creationMode: { type: String, enum: ['assign', 'propose'], immutable: true },
  standaloneReason: { type: String, maxlength: 1000 },
  approval: { type: String, enum: ['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected'] },
  aggregationMode: { type: String, enum: ['own_key_results', 'children_only', 'blended'] },
  // Explicit only: legacy documents never acquire invented configuration on hydration.
  aggregationConfig: { type: new mongoose.Schema({
    mode: { type: String, enum: ['own_key_results', 'children_only', 'blended'], required: true },
    ownShareBps: { type: Number, required: true, min: 0, max: 10000, validate: Number.isSafeInteger },
    childShareBps: { type: Number, required: true, min: 0, max: 10000, validate: Number.isSafeInteger },
    children: { type: [new mongoose.Schema({ goalId: { type: mongoose.Schema.Types.ObjectId, ref: 'Goal', required: true },
      weightBps: { type: Number, required: true, min: 1, max: 10000, validate: Number.isSafeInteger } }, { _id: false })], default: [] },
  }, { _id: false }), default: undefined },
  verificationIncomplete: { type: Boolean },
  reportedProgress: { type: Number, min: 0, max: 100 },
  verifiedProgress: { type: Number, min: 0, max: 100 },
  verificationStatus: { type: String, enum: ['unverified', 'partially_verified', 'verified'] },
  version: { type: Number, min: 1, validate: Number.isSafeInteger },
  // No defaults: old records require explicit Stage 09 migration/review.
  // Separate from definition and approval versions; initialize explicitly for new Goals.
  checkInRevision: { type: Number, min: 0, max: Number.MAX_SAFE_INTEGER, validate: Number.isSafeInteger },
  approvalRevision: { type: Number, min: 0, max: Number.MAX_SAFE_INTEGER, validate: Number.isSafeInteger },
  // Explicit Stage 13 initialization only; legacy completion is never inferred.
  completionRevision: { type:Number,min:0,max:Number.MAX_SAFE_INTEGER,validate:Number.isSafeInteger },
  currentCompletionRequestId: { type:mongoose.Schema.Types.ObjectId,ref:'GoalCompletionRequest' },
  confirmedCompletionId: { type:mongoose.Schema.Types.ObjectId,ref:'GoalCompletionRequest' },
  completedAt: { type:Date },
  historySequence: { type:Number,min:0,max:Number.MAX_SAFE_INTEGER,validate:Number.isSafeInteger },
  historyCoverage: { type:String,enum:['complete','partial','unknown'] },
  historyInitializedAt: { type:Date },
  currentSubmissionId: { type: mongoose.Schema.Types.ObjectId, ref: 'GoalApprovalSubmission' },
  approvedSubmissionId: { type: mongoose.Schema.Types.ObjectId, ref: 'GoalApprovalSubmission' },
  approvedVersion: { type: Number, min: 1, max: Number.MAX_SAFE_INTEGER, validate: value => value == null || Number.isSafeInteger(value) },
}, { timestamps: true, collection: 'goals' });

schema.index({ organizationId: 1, planId: 1, level: 1 });
schema.index({ organizationId: 1, ownerEmployeeId: 1, createdAt: -1 });
schema.index({ organizationId: 1, teamId: 1 });
schema.index({ organizationId: 1, departmentId: 1, planId: 1 });
schema.index({ parentGoalId: 1 });
module.exports = mongoose.model('Goal', schema);
