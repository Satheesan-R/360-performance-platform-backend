const User = require('../../auth/models/usermodel');
const Employee = require('../../auth/models/employee');
const Team = require('../models/team');
const { company, employeeScope } = require('./structurequeries');

async function managedTeams(userId) {
  const organization = await company();
  const user = await User.findOne({ _id: userId, role: 'tech_lead', status: 'active' })
    .select('employee').lean();
  const scope = employeeScope(organization._id);
  const lead = user?.employee && await Employee.exists({ _id: user.employee, ...scope });
  if (!lead) return [];

  const teams = await Team.find({
    organizationId: organization._id, teamLeadEmployeeId: lead._id, status: 'active',
  }).select('name code description status departmentId teamLeadEmployeeId')
    .populate({ path: 'departmentId', select: 'name', match: { organizationId: organization._id } })
    .sort({ name: 1, _id: 1 }).lean();

  return Promise.all(teams.map(async (team) => {
    const employees = await Employee.find({ teamId: team._id, departmentId: team.departmentId?._id ?? null, ...scope })
      .select('employeeNumber firstName lastName workEmail jobTitle employmentTypeName employmentTypeId managerId user')
      .populate([
        { path: 'managerId', select: 'firstName lastName', match: scope },
        { path: 'employmentTypeId', select: 'name' },
        { path: 'user', select: 'role -_id' },
      ])
      .sort({ firstName: 1, lastName: 1, _id: 1 }).lean();
    return { team, employees };
  }));
}

module.exports = { managedTeams };
