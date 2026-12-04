const { scopes, forbidden } = require('./create-objective.validation');
const { fail } = require('./validation');
const same = (a, b) => a != null && b != null && String(a) === String(b);
const id = (value) => value == null ? null : String(value);
const name = (employee) => `${employee.firstName} ${employee.lastName}`.trim();
const managerRole = (role) => ['department_manager', 'tech_lead'].includes(role);

// Shared capability projection; callers supply database-resolved relationships.
function creationCapabilities(actor) {
  const trusted = actor?.user?.status === 'active' && actor.organizationStatus === 'active'
    && same(actor.user.employee, actor.employee?._id) && same(actor.employee?.organizationId, actor.organizationId);
  return { assign: Boolean(trusted && (['hr', 'admin'].includes(actor.user.role)
    || managerRole(actor.user.role) && ((actor.managedDepartmentIds?.length || 0) > 0
      || (actor.managedTeamIds?.length || 0) > 0 || (actor.activeReportIds?.length || 0) > 0))),
  propose: Boolean(trusted) };
}

// Each successful proof records every existing document on which it depends.
// The writer modifies these documents before repeating the proof in its session.
function view(snapshot) {
  const dependencies = new Map();
  const maps = Object.fromEntries(['User', 'Employee', 'Department', 'Team', 'GoalPlan', 'Goal'].map((model) =>
    [model, new Map((snapshot[model] || []).map((doc) => [id(doc._id), doc]))]));
  function get(model, key) {
    const doc = maps[model]?.get(id(key));
    if (doc) dependencies.set(`${model}:${doc._id}`, { model, id: doc._id });
    return doc;
  }
  const organization = snapshot.organization;
  const user = get('User', snapshot.userId);
  if (!user || user.status !== 'active') fail('Account unavailable', 401);
  const employee = get('Employee', user.employee);
  if (!organization) fail('Set up the organization before managing goals', 409);
  if (organization.status !== 'active' || !employee || !same(employee.organizationId, organization._id)
    || employee.user && !same(employee.user, user._id)) forbidden();
  dependencies.set(`Organization:${organization._id}`, { model: 'Organization', id: organization._id });
  const accountByEmployee = new Map((snapshot.User || []).map((account) => [id(account.employee), account._id]));
  const ctx = { get, maps, dependencies, organization, user, employee,
    admin: ['hr', 'admin'].includes(user.role), accountByEmployee };
  return ctx;
}
function department(ctx, key) {
  const doc = ctx.get('Department', key);
  return doc?.status === 'active' && same(doc.organizationId, ctx.organization._id) ? doc : null;
}
function team(ctx, key) {
  const doc = ctx.get('Team', key);
  return doc?.status === 'active' && same(doc.organizationId, ctx.organization._id)
    && department(ctx, doc.departmentId) ? doc : null;
}
function managesDepartment(ctx, doc) {
  return Boolean(doc && ctx.user.role === 'department_manager' && same(doc.headEmployeeId, ctx.employee._id));
}
function managesTeam(ctx, doc) {
  return Boolean(doc && managerRole(ctx.user.role) && (same(doc.teamLeadEmployeeId, ctx.employee._id)
    || managesDepartment(ctx, department(ctx, doc.departmentId))));
}
function membership(ctx, employee, scope, unit = {}) {
  if (!employee || !same(employee.organizationId, ctx.organization._id)) return null;
  if (scope === 'organization') return { departmentId: null, teamId: null };
  if (scope === 'department') {
    const dep = department(ctx, unit.departmentId);
    return dep && (same(employee.departmentId, dep._id) || same(dep.headEmployeeId, employee._id))
      ? { departmentId: dep._id, teamId: null } : null;
  }
  if (scope === 'team') {
    const selected = team(ctx, unit.teamId);
    return selected && (same(selected.teamLeadEmployeeId, employee._id)
      || same(employee.teamId, selected._id) && same(employee.departmentId, selected.departmentId))
      ? { departmentId: selected.departmentId, teamId: selected._id } : null;
  }
  if (scope !== 'individual') return null;
  const dep = employee.departmentId ? department(ctx, employee.departmentId) : null;
  const memberTeam = employee.teamId ? team(ctx, employee.teamId) : null;
  if (employee.departmentId && !dep || employee.teamId && (!memberTeam || !same(memberTeam.departmentId, dep?._id))) return null;
  return { departmentId: dep?._id || null, teamId: memberTeam?._id || null };
}
function activeOwner(ctx, key) {
  const employee = ctx.get('Employee', key);
  const account = ctx.get('User', ctx.accountByEmployee.get(id(key)));
  return employee && same(employee.organizationId, ctx.organization._id) && account?.status === 'active'
    && same(account.employee, employee._id) && (!employee.user || same(employee.user, account._id)) ? employee : null;
}
function canAssign(ctx, scope, owner, unit) {
  if (ctx.admin) return true;
  if (!managerRole(ctx.user.role) || scope === 'organization') return false;
  if (scope === 'department') return managesDepartment(ctx, department(ctx, unit.departmentId));
  if (scope === 'team') return managesTeam(ctx, team(ctx, unit.teamId));
  return same(owner.managerId, ctx.employee._id)
    || managesDepartment(ctx, department(ctx, owner.departmentId)) || managesTeam(ctx, team(ctx, owner.teamId));
}
function assignment(ctx, q) {
  const owner = activeOwner(ctx, q.mode === 'propose' ? ctx.employee._id : q.ownerId);
  const units = membership(ctx, owner, q.scope, q);
  if (!owner || !units || (q.mode === 'propose' ? q.scope !== 'individual' : !canAssign(ctx, q.scope, owner, q))) return null;
  return { owner, ...units, scope: q.scope };
}
function capabilities(ctx) {
  const managedDepartments = [...ctx.maps.Department.values()].filter((doc) => department(ctx, doc._id) && managesDepartment(ctx, doc));
  const managedTeams = [...ctx.maps.Team.values()].filter((doc) => team(ctx, doc._id) && managesTeam(ctx, doc));
  const reports = [...ctx.maps.Employee.values()].filter((doc) => same(doc.managerId, ctx.employee._id) && activeOwner(ctx, doc._id));
  return creationCapabilities({ user: ctx.user, employee: ctx.employee, organizationId: ctx.organization._id,
    organizationStatus: ctx.organization.status, managedDepartmentIds: managedDepartments.map((doc) => doc._id),
    managedTeamIds: managedTeams.map((doc) => doc._id), activeReportIds: reports.map((doc) => doc._id) });
}
module.exports = { creationCapabilities, assignment, view };
