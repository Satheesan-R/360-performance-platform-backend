const User = require('../../auth/models/usermodel');
const Employee = require('../../auth/models/employee');
const Team = require('../models/team');
const { company, employeeScope } = require('./structurequeries');

async function employeeTeam(userId) {
  const organization = await company();
  const user = await User.findOne({ _id: userId, role: 'employee', status: 'active' }).select('employee').lean();
  const scope = employeeScope(organization._id);
  const manager = { path: 'managerId', select: 'firstName lastName jobTitle', match: scope };
  const employee = user?.employee && await Employee.findOne({ _id: user.employee, ...scope })
    .select('teamId departmentId managerId').populate(manager).lean();
  const self = employee ? { _id: employee._id, managerId: employee.managerId } : null;

  const team = employee?.teamId && employee.departmentId && await Team.findOne({
    _id: employee.teamId, departmentId: employee.departmentId, organizationId: organization._id, status: 'active',
  }).select('name departmentId teamLeadEmployeeId')
    .populate({
      path: 'departmentId',
      select: 'name headEmployeeId',
      match: { organizationId: organization._id },
      populate: { path: 'headEmployeeId', select: 'firstName lastName jobTitle managerId', match: scope, populate: manager },
    })
    .populate({ path: 'teamLeadEmployeeId', select: 'firstName lastName jobTitle managerId', match: scope, populate: manager })
    .lean();
  if (!team?.departmentId) return { self, team: null, members: [] };

  const members = await Employee.find({ teamId: team._id, departmentId: team.departmentId._id, ...scope })
    .select('firstName lastName jobTitle managerId user').populate(manager).populate({ path: 'user', select: 'role' })
    .sort({ firstName: 1, lastName: 1, _id: 1 }).lean();
  const { teamLeadEmployeeId: techLead, departmentId, ...teamDetails } = team;
  const { headEmployeeId: departmentManager, ...department } = departmentId;
  return {
    self,
    team: { ...teamDetails, departmentId: department },
    members,
    techLead: techLead ?? null,
    departmentManager: departmentManager ?? null,
  };
}

module.exports = { employeeTeam };
