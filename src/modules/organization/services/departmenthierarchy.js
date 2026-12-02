const User = require('../../auth/models/usermodel');
const Department = require('../models/department');
const Team = require('../models/team');
const Employee = require('../../auth/models/employee');
const {
  company,
  departmentRecord,
  employeeScope,
  employeeFields,
  employeeRelations,
} = require('./structurequeries');

function groupHierarchy(department, teams, employees) {
  const grouped = new Map(teams.map((team) => [String(team._id), { ...team, employees: [] }]));
  const unassignedEmployees = [];

  for (const employee of employees) {
    const teamId = employee.teamId?._id ?? employee.teamId;
    const team = teamId ? grouped.get(String(teamId)) : null;

    if (team) {
      team.employees.push(employee);
    } else {
      unassignedEmployees.push({
        ...employee,
        unassignedReason: teamId ? 'team-not-in-department' : 'no-team',
      });
    }
  }

  const branches = [...grouped.values()].map((team) => ({
    ...team,
    employeeCount: team.employees.length,
  }));

  return {
    department,
    teams: branches,
    unassignedEmployees,
    summary: {
      teamCount: teams.length,
      employeeCount: employees.length,
      unassignedEmployeeCount: unassignedEmployees.length,
    },
  };
}

async function departmentHierarchy(id) {
  const organization = await company();
  const department = await departmentRecord(id, organization._id);

  return buildHierarchy(department, organization._id);
}

async function buildHierarchy(department, organizationId, includeEmploymentType = false) {
  const [teams, employees] = await Promise.all([
    Team.find({ departmentId: department._id, organizationId })
      .sort({ name: 1, _id: 1 })
      .populate('teamLeadEmployeeId', 'employeeNumber firstName lastName jobTitle workEmail')
      .lean(),
    Employee.find({ departmentId: department._id, ...employeeScope(organizationId) })
      .select(includeEmploymentType ? employeeFields + ' employmentTypeId employmentTypeName' : employeeFields)
      .sort({ firstName: 1, lastName: 1, _id: 1 })
      .populate(includeEmploymentType
        ? [...employeeRelations, { path: 'employmentTypeId', select: 'name' }]
        : employeeRelations)
      .lean(),
  ]);

  return groupHierarchy(department, teams, employees);
}

async function managedDepartments(userId) {
  const organization = await company();
  const user = await User.findOne({ _id: userId, role: 'department_manager', status: 'active' })
    .select('employee').lean();
  if (!user?.employee) return [];
  const manager = await Employee.exists({ _id: user.employee, ...employeeScope(organization._id) });
  if (!manager) return [];

  const departments = await Department.find({
    organizationId: organization._id, headEmployeeId: manager._id, status: 'active',
  }).sort({ name: 1, _id: 1 })
    .populate('headEmployeeId', 'employeeNumber firstName lastName jobTitle workEmail')
    .lean();
  return Promise.all(departments.map((department) => buildHierarchy(department, organization._id, true)));
}

module.exports = { departmentHierarchy, managedDepartments, groupHierarchy };
