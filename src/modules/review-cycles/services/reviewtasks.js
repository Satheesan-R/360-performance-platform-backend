const EmployeeReview = require('../models/employeereview');
const Snapshot = require('../../review-templates/models/templatesnapshot');
const User = require('../../auth/models/usermodel');
const Employee = require('../../auth/models/employee');
const { templateCriteria } = require('../../review-templates/services/templaterelations');
const { fail, objectId, pagination } = require('../../organization/services/validation');

async function reviewer(userId) {
  const user = await User.findOne({ _id: userId, status: 'active' }).select('employee').lean();
  if (!user?.employee) fail('An active employee account is required', 403);
  return String(user.employee);
}

async function listTasks(userId, query) {
  const employeeId = await reviewer(userId);
  const { page, limit } = pagination(query);
  const filter = { 'tasks.reviewerEmployeeId': employeeId };
  const [reviews, total] = await Promise.all([
    EmployeeReview.find(filter).select('employeeId cycleId tasks._id tasks.role tasks.status tasks.reviewerEmployeeId')
      .populate('employeeId', 'firstName lastName employeeNumber')
      .populate('cycleId', 'name endDate')
      .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    EmployeeReview.countDocuments(filter),
  ]);
  return {
    tasks: reviews.flatMap(({ _id, employeeId: employee, cycleId: cycle, tasks }) => tasks
      .filter((task) => String(task.reviewerEmployeeId) === employeeId)
      .map(({ _id: taskId, role, status }) => ({ reviewId: _id, taskId, employee, cycle, role, status }))),
    pagination: { page, totalPages: Math.ceil(total / limit) },
  };
}

async function loadTask(userId, reviewId, taskId) {
  objectId(reviewId, 'reviewId');
  objectId(taskId, 'taskId');
  const employeeId = await reviewer(userId);
  const review = await EmployeeReview.findOne({
    _id: reviewId, tasks: { $elemMatch: { _id: taskId, reviewerEmployeeId: employeeId } },
  }).lean();
  if (!review) fail('Review task was not found', 404);
  const task = review.tasks.find((item) => String(item._id) === taskId.toLowerCase());
  const snapshot = await Snapshot.findOne({ _id: review.templateSnapshotId, organizationId: review.organizationId }).lean();
  if (!snapshot) fail('The review template snapshot is unavailable', 409);
  return { review, task, configuration: snapshot.configuration };
}

async function getTask(userId, reviewId, taskId) {
  const { review, task, configuration } = await loadTask(userId, reviewId, taskId);
  const { framework, sections, evidenceRequired } = configuration;
  return { version: review.__v, status: task.status, role: task.role, answers: task.answers,
    name: configuration.name, sections, evidenceRequired, ratingScale: framework.ratingScale,
    competencies: framework.competencies, kpis: framework.kpis };
}

function parseAnswers(configuration, input, submit) {
  if (!Array.isArray(input) || input.length > configuration.sections.length) fail('Invalid review answers');
  const sections = new Map(configuration.sections.map((section) => [String(section._id), section]));
  const ratings = new Map();
  const scale = configuration.framework.ratingScale;
  const seen = new Set();
  const answers = input.map((value) => {
    const section = sections.get(value?.sectionId);
    if (!section || seen.has(value.sectionId)) fail('Invalid review section');
    seen.add(value.sectionId);
    const criteria = new Set([...section.competencyIds, ...section.kpiIds].map(String));
    const kpis = new Set(section.kpiIds.map(String));
    const questionIds = new Set(section.questions.map((question) => String(question._id)));
    const { comments, evidence, criteria: supplied, questions } = value;
    if (typeof comments !== 'string' || comments.length > 2000 || typeof evidence !== 'string' || evidence.length > 2000 ||
        !Array.isArray(supplied) || supplied.length > criteria.size || !Array.isArray(questions) || questions.length > questionIds.size) fail('Invalid section answers');
    if (evidence && !/^https:\/\//i.test(evidence)) fail('Evidence must be an HTTPS link');
    const criterionAnswers = supplied.map((item) => {
      const { id, rating, actual } = item || {};
      const validRating = Number.isInteger(rating) && rating >= scale.min && rating <= scale.max;
      const validActual = typeof actual === 'number' && Number.isFinite(actual);
      if (!criteria.delete(id) || ((submit || rating !== undefined) && !validRating) ||
          (kpis.has(id) ? ((submit || actual !== undefined) && !validActual) : actual !== undefined)) fail('Enter a valid criterion rating and KPI result');
      if (validRating) ratings.set(id, rating);
      return { id, ...(validRating ? { rating } : {}), ...(validActual ? { actual } : {}) };
    });
    const questionAnswers = questions.map((item) => {
      const { id, answer } = item || {};
      if (!questionIds.delete(id) || typeof answer !== 'string' || !answer.trim() || answer.length > 2000) fail('Enter a valid written answer');
      return { id, answer: answer.trim() };
    });
    if (submit && (criteria.size || section.questions.some((question) => question.required && questionIds.has(String(question._id))) ||
        (section.commentsRequired && !comments.trim()) || ((section.evidenceRequired || configuration.evidenceRequired) && !evidence.trim()))) {
      fail('Complete all required fields in ' + section.title);
    }
    return { sectionId: value.sectionId, comments: section.allowComments === false ? '' : comments.trim(), evidence, criteria: criterionAnswers, questions: questionAnswers };
  });
  if (submit && configuration.sections.some((section) => section.required && !seen.has(String(section._id)))) fail('Complete all required review sections');

  let score;
  if (submit) {
    const weights = configuration.criteriaWeights || templateCriteria(configuration, configuration.framework);
    const scored = weights.filter((item) => ratings.has(item.criterionId) && item.effectiveWeight > 0);
    const total = scored.reduce((sum, item) => sum + item.effectiveWeight, 0);
    if (!total) fail('Provide ratings for the scored criteria');
    score = scored.reduce((sum, item) => sum + ratings.get(item.criterionId) * item.effectiveWeight, 0) / total;
  }
  return { answers, score };
}

async function saveTask(userId, reviewId, taskId, body) {
  if (!Number.isInteger(body?.version) || typeof body.submit !== 'boolean') fail('A valid task version and submit choice are required');
  const { review, task, configuration } = await loadTask(userId, reviewId, taskId);
  if (task.status === 'submitted' || review.__v !== body.version) fail('The review changed. Reload and try again', 409);
  const { answers, score } = parseAnswers(configuration, body.answers, body.submit);
  const taskIndex = review.tasks.findIndex((item) => String(item._id) === String(task._id));
  const path = 'tasks.' + taskIndex + '.';
  const changes = { [path + 'answers']: answers, [path + 'status']: body.submit ? 'submitted' : 'in_progress' };
  if (body.submit) {
    changes[path + 'submittedAt'] = new Date();
    changes[path + 'score'] = score;
    if (review.tasks.every((item, index) => index === taskIndex || item.status === 'submitted')) {
      changes.completedAt = new Date();
      changes.finalScore = review.tasks.reduce((total, item, index) =>
        total + (index === taskIndex ? score : item.score) * configuration.framework.reviewerWeights[item.role] / 100, 0);
    }
  }
  const result = await EmployeeReview.updateOne({ _id: review._id, __v: body.version }, { $set: changes, $inc: { __v: 1 } });
  if (!result.modifiedCount) fail('Another reviewer saved an update. Reload and try again', 409);
  return { version: body.version + 1, status: changes[path + 'status'], answers };
}

async function reassignTask(cycle, reviewId, taskId, userId, body) {
  objectId(reviewId, 'reviewId');
  objectId(taskId, 'taskId');
  const reviewerEmployeeId = objectId(body?.reviewerEmployeeId, 'reviewerEmployeeId').toLowerCase();
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > 500 || !Number.isInteger(body.version)) fail('Provide the current version and a reassignment reason up to 500 characters');
  if (!await User.exists({ _id: userId, role: 'hr', status: 'active' })) fail('Only active HR users may reassign reviews', 403);
  const review = await EmployeeReview.findOne({ _id: reviewId, cycleId: cycle._id, organizationId: cycle.organizationId }).lean();
  if (!review) fail('Employee review was not found', 404);
  const index = review.tasks.findIndex((task) => String(task._id) === taskId.toLowerCase());
  const task = review.tasks[index];
  if (!task || task.status === 'submitted' || task.role === 'self' || review.__v !== body.version) fail('The task cannot be reassigned. Reload and check its latest status', 409);
  if ([String(review.employeeId), String(task.reviewerEmployeeId)].includes(reviewerEmployeeId)) fail('Choose a different reviewer');
  if (!await Employee.exists({ _id: reviewerEmployeeId, $or: [{ organizationId: cycle.organizationId }, { organizationId: null }] }) ||
      !await User.exists({ employee: reviewerEmployeeId, status: 'active' })) fail('Choose an active reviewer in this organization');
  const prefix = 'tasks.' + index + '.';
  const result = await EmployeeReview.updateOne({ _id: review._id, __v: body.version }, {
    $set: { [prefix + 'reviewerEmployeeId']: reviewerEmployeeId, [prefix + 'status']: 'pending', [prefix + 'answers']: null },
    $push: { reassignmentHistory: { taskId: task._id, previousReviewerId: task.reviewerEmployeeId, reviewerEmployeeId, changedBy: userId, reason, changedAt: new Date() } },
    $inc: { __v: 1 },
  });
  if (!result.modifiedCount) fail('The review changed. Reload and try again', 409);
  return { version: body.version + 1 };
}

async function listResults(cycle, query) {
  const { page, limit } = pagination(query);
  const filter = { cycleId: cycle._id, organizationId: cycle.organizationId };
  const [reviews, total] = await Promise.all([
    EmployeeReview.find(filter).populate('employeeId', 'firstName lastName employeeNumber')
      .sort({ employeeId: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    EmployeeReview.countDocuments(filter),
  ]);
  const visibleReviews = reviews.map((review) => ({ ...review, tasks: review.tasks.map(({ answers, ...task }) =>
    task.status === 'submitted' ? { ...task, answers } : task) }));
  return { reviews: visibleReviews, pagination: { page, total, totalPages: Math.ceil(total / limit) } };
}

module.exports = { listTasks, getTask, saveTask, listResults, reassignTask };
