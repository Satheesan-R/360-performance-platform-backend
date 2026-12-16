const mongoose = require('mongoose');
const Cycle = require('../models/reviewcycle');
const EmployeeReview = require('../models/employeereview');
const User = require('../../auth/models/usermodel');
const Employee = require('../../auth/models/employee');
const Team = require('../../organization/models/team');
const Snapshot = require('../../review-templates/models/templatesnapshot');
const { getCycle } = require('./cycleservice');
const { fail } = require('../../organization/services/validation');

async function publishCycle(id, version, userId) {
  if (!Number.isInteger(version) || version < 0) fail('A valid cycle version is required');
  if (!await User.exists({ _id: userId, role: 'hr', status: 'active' })) fail('Only active HR users may publish review cycles', 403);
  const cycle = await getCycle(id);
  if (cycle.status === 'published') return cycle;
  if (cycle.__v !== version || cycle.status !== 'draft') fail('The cycle changed. Reload and try again', 409);
  const snapshot = await Snapshot.findOne({ _id: cycle.templateSnapshotId, organizationId: cycle.organizationId }).lean();
  const roles = snapshot?.configuration.framework?.enabledReviewers;
  if (!roles?.length || !cycle.employeeIds.length) fail('The cycle needs participants and a valid approved template snapshot', 409);

  const participants = await Employee.find({
    _id: { $in: cycle.employeeIds },
    $or: [{ organizationId: cycle.organizationId }, { organizationId: null }],
  }).select('_id employeeNumber managerId teamId').lean();
  if (participants.length !== cycle.employeeIds.length) fail('Some participants are no longer available', 409);
  const teamIds = participants.flatMap((employee) => employee.teamId ? [employee.teamId] : []);
  const teams = await Team.find({ _id: { $in: teamIds }, organizationId: cycle.organizationId, status: 'active' })
    .select('teamLeadEmployeeId').lean();
  const byTeam = new Map(teams.map((team) => [String(team._id), team.teamLeadEmployeeId]));
  const mappings = new Map((cycle.reviewerAssignments || []).map((item) => [String(item.employeeId) + ':' + item.role, item.reviewerEmployeeId]));
  const reviews = participants.map((employee) => {
    const employeeId = String(employee._id);
    const tasks = roles.map((role) => {
      const reviewer = role === 'self' ? employee._id
        : role === 'manager' ? employee.managerId
        : role === 'tech_lead' ? byTeam.get(String(employee.teamId))
        : mappings.get(employeeId + ':' + role);
      if (!reviewer || (role !== 'self' && String(reviewer) === employeeId)) {
        fail('Missing eligible ' + role + ' reviewer for ' + employee.employeeNumber, 409);
      }
      return { role, reviewerEmployeeId: reviewer };
    });
    return { organizationId: cycle.organizationId, cycleId: cycle._id,
      employeeId: employee._id, templateSnapshotId: snapshot._id, tasks };
  });
  const reviewerIds = [...new Set(reviews.flatMap((review) => review.tasks.map((task) => String(task.reviewerEmployeeId))))];
  const reviewers = await Employee.countDocuments({
    _id: { $in: reviewerIds },
    $or: [{ organizationId: cycle.organizationId }, { organizationId: null }],
  });
  const active = await User.countDocuments({ employee: { $in: reviewerIds }, status: 'active' });
  if (reviewers !== reviewerIds.length || active !== reviewerIds.length) fail('All assigned reviewers must have active accounts in this organization', 409);

  return mongoose.connection.transaction(async (session) => {
    const published = await Cycle.findOneAndUpdate(
      { _id: cycle._id, organizationId: cycle.organizationId, __v: version, status: 'draft' },
      { $set: { status: 'published', publishedAt: new Date() }, $inc: { __v: 1 } },
      { session, new: true, runValidators: true },
    ).lean();
    if (!published) fail('The cycle changed. Reload and try again', 409);
    await EmployeeReview.insertMany(reviews, { session });
    return published;
  });
}

module.exports = { publishCycle };
