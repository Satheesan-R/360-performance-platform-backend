const mongoose = require('mongoose');
const Employee = require('../../auth/models/employee');
const Team = require('../../organization/models/team');
const Department = require('../../organization/models/department');
const Organization = require('../../organization/models/organization');
const User = require('../../auth/models/usermodel');
const { creationCapabilities } = require('./create-objective.policy');
const access = require('./access');
const { fail } = require('./validation');

// Shared only by the restarted Goal APIs; legacy access remains unchanged.
const sessionQuery = (query, session) => session ? query.session(session) : query;

async function resolveActor(req, session = null) {
  const ctx = await access.context(req.user, session);
  if (!ctx.employee || !access.same(ctx.employee.organizationId, ctx.organizationId)) {
    fail('Link an employee profile to this organization before accessing goals', 403);
  }
  if (ctx.employee.user && !access.same(ctx.employee.user, ctx.user._id)) fail('Employee identity is inconsistent', 403);
  const organization = await sessionQuery(Organization.findOne({ _id: ctx.organizationId, status: 'active' }).select('_id'), session).lean();
  if (!organization) fail('Organization is unavailable', 403);
  ctx.organizationStatus = 'active';
  const departments = await sessionQuery(Department.find({ organizationId: ctx.organizationId, status: 'active', $or: [
    { _id: ctx.employee.departmentId || null }, { headEmployeeId: ctx.employee._id },
  ] }).select('_id headEmployeeId'), session).lean();
  ctx.visibleDepartmentIds = departments.map((doc) => doc._id);
  ctx.managedDepartmentIds = ctx.user.role === 'department_manager'
    ? departments.filter((doc) => access.same(doc.headEmployeeId, ctx.employee._id)).map((doc) => doc._id) : [];
  const reports = await sessionQuery(Employee.find({ organizationId: ctx.organizationId, managerId: ctx.employee._id }).select('_id'), session).lean();
  const activeReports = reports.length ? await sessionQuery(User.find({ employee: { $in: reports.map((doc) => doc._id) }, status: 'active' })
    .select('employee'), session).lean() : [];
  ctx.activeReportIds = activeReports.map((doc) => doc.employee);
  if (!ctx.admin) {
    // MongoDB transactions require sequential operations on their session.
    const employees = await sessionQuery(Employee.find({ organizationId: ctx.organizationId, _id: { $in: ctx.employeeIds } }).select('_id'), session).lean();
    const teams = await sessionQuery(Team.find({ organizationId: ctx.organizationId, _id: { $in: ctx.visibleTeamIds } }).select('_id'), session).lean();
    ctx.employeeIds = employees.map((employee) => employee._id);
    ctx.visibleTeamIds = teams.map((team) => team._id);
  }
  return { ...ctx, employeeId: String(ctx.employee._id) };
}

function goalVisibility(actor) {
  if (actor.admin) return {};
  return { $or: [...access.visibility(actor).$or, { level: 'department', $or: [
    { departmentId: { $in: actor.visibleDepartmentIds || [] } }, { ownerEmployeeId: actor.employee._id },
  ] }] };
}

// Recognize restarted provenance across business-version increments. A stray
// legacy approval field never establishes an approval workflow.
function initialApprovalExpression() {
  return { $cond: [{ $and: [
    { $in: ['$creationMode', ['assign', 'propose']] }, { $gte: ['$version', 1] }, { $lte: ['$version', Number.MAX_SAFE_INTEGER] },
    { $eq: [{ $convert: { input: '$version', to: 'long', onError: null, onNull: null } }, '$version'] },
    { $eq: [{ $type: '$createdByEmployeeId' }, 'objectId'] },
    { $in: ['$approval', ['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected']] }, { $in: ['$aggregationMode', ['own_key_results','children_only','blended']] },
  ] }, '$approval', null] };
}

function planReadFilter(actor) {
  if (!actor || actor.user?.status !== 'active' || !mongoose.isObjectIdOrHexString(actor.organizationId)
    || !mongoose.isObjectIdOrHexString(actor.employee?._id)
    || !access.same(actor.employee.organizationId, actor.organizationId)) return null;
  return { organizationId: new mongoose.Types.ObjectId(String(actor.organizationId)) };
}

function authorizedGoalStages(actor, planId) {
  const scope = planReadFilter(actor);
  if (!scope) fail('Goal read scope unavailable', 403);
  return [
    { $match: { ...scope, planId, ...goalVisibility(actor) } },
    { $lookup: { from: Employee.collection.name, localField: 'ownerEmployeeId', foreignField: '_id',
      pipeline: [
        { $match: scope },
        { $project: { firstName: 1, lastName: 1 } },
      ], as: 'owner' } },
    { $unwind: '$owner' }, // Exclude missing, null-org and foreign-org owners before counts.
  ];
}

function canCreatePlan(actor) {
  // Actor is resolved from the database on every request, never from body/query or JWT role.
  // No management grant mechanism is currently enforced by this module.
  return Boolean(planReadFilter(actor) && mongoose.isObjectIdOrHexString(actor.user._id)
    && access.same(actor.user.employee, actor.employee._id) && actor.admin === true
    && ['hr', 'admin'].includes(actor.user.role));
}

module.exports = { resolveActor, planReadFilter, authorizedGoalStages, canCreatePlan,
  goalVisibility, initialApprovalExpression, creationCapabilities };
