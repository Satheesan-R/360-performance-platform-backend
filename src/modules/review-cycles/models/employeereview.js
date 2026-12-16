const mongoose = require('mongoose');

const task = new mongoose.Schema({
  role: { type: String, enum: ['self', 'peer', 'manager', 'tech_lead'], required: true },
  reviewerEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  answers: { type: mongoose.Schema.Types.Mixed, default: null },
  submittedAt: { type: Date },
  score: { type: Number },
  status: { type: String, enum: ['pending', 'in_progress', 'submitted'], default: 'pending' },
});

const review = new mongoose.Schema({
  organizationId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  cycleId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReviewCycle', required: true, immutable: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, immutable: true },
  templateSnapshotId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReviewTemplateSnapshot', required: true, immutable: true },
  finalScore: { type: Number },
  completedAt: { type: Date },
  reassignmentHistory: [{
    taskId: mongoose.Schema.Types.ObjectId,
    previousReviewerId: mongoose.Schema.Types.ObjectId,
    reviewerEmployeeId: mongoose.Schema.Types.ObjectId,
    changedBy: mongoose.Schema.Types.ObjectId,
    reason: String,
    changedAt: Date,
  }],
  tasks: { type: [task], required: true },
}, { timestamps: true, collection: 'employeeReviews' });

review.index({ cycleId: 1, employeeId: 1 }, { unique: true });
review.index({ 'tasks.reviewerEmployeeId': 1 });
module.exports = mongoose.model('EmployeeReview', review);
