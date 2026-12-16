const assert = require('node:assert/strict');
const { test } = require('node:test');
const User = require('../src/modules/auth/models/usermodel');
const Snapshot = require('../src/modules/review-templates/models/templatesnapshot');
const Review = require('../src/modules/review-cycles/models/employeereview');
const service = require('../src/modules/review-cycles/services/reviewtasks');

const reviewId = '507f1f77bcf86cd799439011';
const taskId = '507f1f77bcf86cd799439012';
const employee = '507f1f77bcf86cd799439013';
const chain = (record) => ({ select() { return this; }, lean: async () => record });

test('task submissions require every required section and finalize only with remaining reviews submitted', async (t) => {
  t.mock.method(User, 'findOne', () => chain({ employee }));
  const reviewerTask = { _id: taskId, reviewerEmployeeId: employee, role: 'self', status: 'pending' };
  const peer = { _id: 'peer-task', role: 'peer', status: 'pending' };
  const review = { _id: reviewId, __v: 0, tasks: [reviewerTask, peer] };
  t.mock.method(Review, 'findOne', (filter) => {
    assert.deepEqual(filter.tasks.$elemMatch, { _id: taskId, reviewerEmployeeId: employee });
    return chain(review);
  });
  t.mock.method(Snapshot, 'findOne', () => chain({ configuration: {
    sections: [{ _id: 'required', title: 'Core', required: true, competencyIds: ['core'], kpiIds: [], questions: [] }],
    framework: { ratingScale: { min: 1, max: 4 }, reviewerWeights: { self: 25, peer: 75 } },
    criteriaWeights: [{ criterionId: 'core', effectiveWeight: 100 }],
  } }));
  const update = t.mock.method(Review, 'updateOne', async () => ({ modifiedCount: 1 }));
  const answers = [{ sectionId: 'required', criteria: [{ id: 'core', rating: 4 }], questions: [], comments: '', evidence: '' }];
  await assert.rejects(service.saveTask(employee, reviewId, taskId, { version: 0, submit: true, answers: [] }), /required review sections/);
  await service.saveTask(employee, reviewId, taskId, { version: 0, submit: true, answers });
  assert.equal(update.mock.calls[0].arguments[1].$set.finalScore, undefined);
  peer.status = 'submitted';
  peer.score = 3;
  await service.saveTask(employee, reviewId, taskId, { version: 0, submit: true, answers });
  assert.equal(update.mock.calls[1].arguments[1].$set.finalScore, 3.25);
});
