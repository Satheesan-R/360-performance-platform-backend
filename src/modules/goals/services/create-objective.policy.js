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
function visible(ctx, goal) {
  if (!same(goal.organizationId, ctx.organization._id)) return false;
  const owner = ctx.get('Employee', goal.ownerEmployeeId);
  if (!owner || !same(owner.organizationId, ctx.organization._id)) return false;
  if (ctx.admin || goal.level === 'organization') return true;
  if (goal.level === 'department') {
    const dep = department(ctx, goal.departmentId);
    return Boolean(dep && (same(owner._id, ctx.employee._id) || same(ctx.employee.departmentId, dep._id)
      || same(dep.headEmployeeId, ctx.employee._id)));
  }
  if (goal.level === 'team') {
    const selected = team(ctx, goal.teamId);
    return Boolean(selected && (same(ctx.employee.teamId, selected._id) || managesTeam(ctx, selected)));
  }
  return goal.level === 'individual' && (same(owner._id, ctx.employee._id)
    || managerRole(ctx.user.role) && (same(owner.managerId, ctx.employee._id)
      || managesDepartment(ctx, department(ctx, owner.departmentId)) || managesTeam(ctx, team(ctx, owner.teamId))));
}
function aligns(ctx, parent, child) {
  // Explicit permitted edges and actual unit relationships, not just a rank.
  if (parent.level === 'organization') return ['department', 'team', 'individual'].includes(child.scope);
  if (parent.level === 'department') return ['team', 'individual'].includes(child.scope)
    && same(parent.departmentId, child.departmentId);
  return parent.level === 'team' && child.scope === 'individual' && same(parent.teamId, child.teamId);
}
function validChain(ctx, goal, planId, seen = new Set()) {
  if (!goal || seen.has(id(goal._id)) || seen.size >= 4 || !same(goal.planId, planId)
    || !same(goal.organizationId, ctx.organization._id) || !scopes.includes(goal.level)
    || !['draft', 'active', 'completed', 'cancelled'].includes(goal.status)) return false;
  seen.add(id(goal._id));
  ctx.get('Goal', goal._id);
  const owner = ctx.get('Employee', goal.ownerEmployeeId);
  const units = membership(ctx, owner, goal.level, goal);
  if (!units) return false;
  if (goal.level === 'organization') return !goal.parentGoalId && !goal.standaloneReason && !goal.teamId && !goal.departmentId;
  if (!goal.parentGoalId) return typeof goal.standaloneReason === 'string' && Boolean(goal.standaloneReason.trim());
  if (goal.standaloneReason) return false;
  const parent = ctx.get('Goal', goal.parentGoalId);
  return Boolean(parent && aligns(ctx, parent, { scope: goal.level, ...units }) && validChain(ctx, parent, planId, seen));
}
function eligibleParent(ctx, goal, selected, planId) {
  return Boolean(goal && ['draft', 'active'].includes(goal.status) && visible(ctx, goal)
    && aligns(ctx, goal, selected) && validChain(ctx, goal, planId));
}
function capabilities(ctx) {
  const managedDepartments = [...ctx.maps.Department.values()].filter((doc) => department(ctx, doc._id) && managesDepartment(ctx, doc));
  const managedTeams = [...ctx.maps.Team.values()].filter((doc) => team(ctx, doc._id) && managesTeam(ctx, doc));
  const reports = [...ctx.maps.Employee.values()].filter((doc) => same(doc.managerId, ctx.employee._id) && activeOwner(ctx, doc._id));
  return creationCapabilities({ user: ctx.user, employee: ctx.employee, organizationId: ctx.organization._id,
    organizationStatus: ctx.organization.status, managedDepartmentIds: managedDepartments.map((doc) => doc._id),
    managedTeamIds: managedTeams.map((doc) => doc._id), activeReportIds: reports.map((doc) => doc._id) });
}
function authorizeSelection(snapshot, q) {
  const ctx = view(snapshot);
  const plan = ctx.get('GoalPlan', q.planId);
  if (!plan || !same(plan.organizationId, ctx.organization._id)) forbidden();
  if (!['draft', 'active'].includes(plan.status)) fail('Goal Plan is no longer editable', 409);
  const selected = assignment(ctx, q);
  if (!selected) forbidden();
  if (q.parentId) {
    const parent = ctx.get('Goal', q.parentId);
    if (parent && visible(ctx, parent) && ['completed', 'cancelled'].includes(parent.status)) fail('Parent Goal is no longer alignable', 409);
    if (!eligibleParent(ctx, parent, selected, plan._id)) forbidden();
  }
  return { ctx, plan, selected, dependencies: [...ctx.dependencies.values()] };
}
function creationOptions(snapshot, q) {
  const ctx = view(snapshot), access = capabilities(ctx);
  if (!access[q.mode]) forbidden();
  const plans = [...ctx.maps.GoalPlan.values()].filter((p) => same(p.organizationId, ctx.organization._id) && ['draft', 'active'].includes(p.status));
  const chosenPlan = plans.find((p) => same(p._id, q.planId));
  const candidates = [];
  for (const scope of scopes) {
    const units = scope === 'department' ? [...ctx.maps.Department.values()].map((doc) => ({ departmentId: id(doc._id) }))
      : scope === 'team' ? [...ctx.maps.Team.values()].map((doc) => ({ teamId: id(doc._id) })) : [{}];
    const owners = q.mode === 'propose' ? [ctx.employee] : [...ctx.maps.Employee.values()];
    for (const unit of units) for (const owner of owners) {
      const tuple = assignment(ctx, { mode: q.mode, scope, ownerId: id(owner._id), ...unit });
      if (tuple) candidates.push(tuple);
    }
  }
  const tuples = chosenPlan ? candidates : [];
  const scoped = tuples.filter((row) => row.scope === q.scope);
  const exact = scoped.filter((row) => (q.scope !== 'department' || same(row.departmentId, q.departmentId))
    && (q.scope !== 'team' || same(row.teamId, q.teamId))
    && (q.scope === 'department' || !q.departmentId) && (q.scope === 'team' || !q.teamId));
  const selected = exact.find((row) => same(row.owner._id, q.mode === 'propose' ? ctx.employee._id : q.ownerId));
  const choice = (key, model) => [...new Map(scoped.filter((row) => row[key]).map((row) => {
    const doc = ctx.get(model, row[key]); return [id(doc._id), { id: id(doc._id), label: doc.name }];
  })).values()];
  return { plans: candidates.length ? plans.map((p) => ({ id: id(p._id), label: p.name })) : [],
    scopes: scopes.filter((scope) => tuples.some((row) => row.scope === scope)).map((scope) => ({ id: scope, label: scope[0].toUpperCase() + scope.slice(1) })),
    departments: q.scope === 'department' ? choice('departmentId', 'Department') : [],
    teams: q.scope === 'team' ? choice('teamId', 'Team') : [],
    owners: [...new Map(exact.map((row) => [id(row.owner._id), { id: id(row.owner._id), label: name(row.owner) }])).values()],
    parents: selected ? [...ctx.maps.Goal.values()].filter((g) => eligibleParent(ctx, g, selected, chosenPlan._id))
      .map((g) => ({ id: id(g._id), label: g.title, scope: g.level })) : [],
    self: { id: id(ctx.employee._id), label: name(ctx.employee) }, access };
}
module.exports = { creationCapabilities, authorizeSelection, creationOptions, name, view, visible, activeOwner, membership, canAssign, validChain };
