'use strict';

const mongoose = require('mongoose');
const {
  ReportError
} = require('./reports-domain');
const same = (a, b) => a != null && b != null && String(a) === String(b);
const assert = (ok, status, code, message = 'Report unavailable.') => {
  if (!ok) throw new ReportError(status, code, message);
};
function trusted(c) {
  const a = c?.actor;
  return c?.allowed === true && a?.user?.status === 'active' && a.organizationStatus === 'active' && mongoose.isObjectIdOrHexString(c.organizationId) && same(a.organizationId, c.organizationId) && same(a.employee?.organizationId, c.organizationId) && same(a.user.employee, a.employee?._id) && (!a.employee.user || same(a.employee.user, a.user._id));
}
// Approved Stage15 export entitlement. Kept separate from report read visibility.
function canExport(c) {
  return Boolean(trusted(c) && c.actor.admin === true && ['hr', 'admin'].includes(c.actor.user.role));
}
function unitChoices(c, snapshot) {
  assert(trusted(c), 403, 'FORBIDDEN');
  const a = c.actor,
    manager = ['department_manager', 'tech_lead'].includes(a.user.role);
  const departments = (snapshot.Department || []).filter(d => same(d.organizationId, c.organizationId));
  const teams = (snapshot.Team || []).filter(t => same(t.organizationId, c.organizationId));
  const teamIds = new Set((a.visibleTeamIds || []).map(String));
  for (const t of teams) if (manager && same(t.teamLeadEmployeeId, a.employee._id)) teamIds.add(String(t._id));
  const departmentIds = new Set((a.visibleDepartmentIds || []).map(String));
  for (const t of teams) if (teamIds.has(String(t._id))) departmentIds.add(String(t.departmentId));
  const allowed = (row, ids) => a.admin === true || row.status === 'active' && ids.has(String(row._id));
  return {
    departments: new Map(departments.filter(d => allowed(d, departmentIds)).map(d => [String(d._id), {
      id: String(d._id),
      title: d.name
    }])),
    teams: new Map(teams.filter(t => allowed(t, teamIds)).map(t => [String(t._id), {
      id: String(t._id),
      title: t.name
    }]))
  };
}
function storedProjection(raw, validated) {
  const value = (cache, proof) => typeof cache === 'number' && Number.isFinite(cache) && cache >= 0 && cache <= 100 && cache === proof ? cache : null;
  return {
    reportedProgress: validated ? value(raw.reportedProgress, validated.reportedProgress) : null,
    verifiedProgress: validated ? value(raw.verifiedProgress, validated.verifiedProgress) : null,
    verificationIncomplete: validated && typeof raw.verificationIncomplete === 'boolean' && raw.verificationIncomplete === validated.verificationIncomplete ? raw.verificationIncomplete : null
  };
}
function actorFromRequest(req) {
  assert(req?.user && !req.user.purpose && mongoose.isObjectIdOrHexString(req.user.id), 401, 'UNAUTHENTICATED', 'Authentication required.');
  return {
    id: String(req.user.id)
  };
}
module.exports = {
  assert,
  same,
  trusted,
  canExport,
  unitChoices,
  storedProjection,
  actorFromRequest
};
