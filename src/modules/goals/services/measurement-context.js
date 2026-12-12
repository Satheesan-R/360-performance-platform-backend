'use strict';
const mongoose = require('mongoose');
const { assert, same, validId } = require('./check-in.validation');
const { validateHistory, projections, normalizeRecord } = require('./measurement-history');
const { VerificationDecision } = require('../models/verification-decision');
const readAccess = require('./readaccess');
const Goal = require('../models/goal'), KeyResult = require('../models/keyresult'), CheckIn = require('../models/goalcheckin');
const Employee = require('../../auth/models/employee'), User = require('../../auth/models/usermodel');
const Submission = require('../models/approval-records').Submission;
async function mappedPerson(employeeId, organizationId, session) {
  if (!validId(employeeId)) return null;
  const employee = await Employee.findOne({ _id: employeeId, organizationId }).session(session).lean();
  if (!employee) return null;
  const accounts = await User.find({ employee: employee._id }).select('_id employee role status').limit(2).session(session).lean();
  if (accounts.length !== 1 || accounts[0].status !== 'active' || employee.user && !same(employee.user, accounts[0]._id)) return null;
  const reverse = await Employee.find({ user: accounts[0]._id }).select('_id').limit(2).session(session).lean();
  if (reverse.length > 1 || reverse[0] && !same(reverse[0]._id, employee._id)) return null;
  return { employee, user: accounts[0] };
}
async function resolveVerifier(raw, organizationId, session) {
  const owner = await mappedPerson(raw.ownerEmployeeId, organizationId, session);
  if (!owner || !validId(raw.approvedSubmissionId)) return { eligible: false, dependencies: [] };
  const assigned = await Submission.findOne({ _id: raw.approvedSubmissionId, goalId: raw._id, planId: raw.planId,
    organizationId, version: raw.version }).select('_id approverEmployeeId').session(session).lean();
  const manager = assigned && await mappedPerson(assigned.approverEmployeeId, organizationId, session);
  const dependencies = [{ model: 'Employee', id: owner.employee._id }, { model: 'User', id: owner.user._id }];
  if (!manager) return { eligible: false, dependencies };
  dependencies.push({ model: 'Employee', id: manager.employee._id }, { model: 'User', id: manager.user._id });
  let authorized = false;
  if (same(owner.employee.managerId, manager.employee._id) && !same(manager.employee._id, owner.employee._id)) {
    const actor = await readAccess.resolveActor({ user: { id: String(manager.user._id) } }, session);
    const stages = readAccess.authorizedGoalStages(actor, raw.planId);
    stages[0] = { $match: { $and: [stages[0].$match, { _id: raw._id }] } };
    authorized = (await Goal.aggregate([...stages, { $limit: 1 }, { $project: { _id: 1 } }]).session(session)).length === 1;
    for (const [model, ids] of [['Department', actor.visibleDepartmentIds || []], ['Team', actor.visibleTeamIds || []]])
      for (const id of ids) dependencies.push({ model, id });
  }
  return { id: String(manager.employee._id), userId: String(manager.user._id), eligible: authorized,
    name: [manager.employee.firstName, manager.employee.lastName].filter(Boolean).join(' '), dependencies };
}
async function authorizeMeasurementRead(base, raw, query, session) {
  const record = await CheckIn.findOne({ _id: query.checkInId, goalId: raw._id, keyResultId: query.krId,
    planId: raw.planId, organizationId: base.organizationId })
    .select('_id ownerEmployeeId actorEmployeeId updatedBy status').session(session).lean();
  assert(record, 404, 'UNAVAILABLE', 'Submission unavailable');
  const self = base.employeeId;
  if (same(raw.ownerEmployeeId, self) || same(record.actorEmployeeId, self) && same(record.updatedBy, base.actor.user._id)) return;
  if (record.status !== 'pending') {
    const historical = await VerificationDecision.exists({ checkInId: record._id, organizationId: base.organizationId,
      verifierEmployeeId: self, goalId: raw._id, keyResultId: query.krId }).session(session);
    assert(historical, 403, 'FORBIDDEN', 'Verification history is not authorized'); return;
  }
  const assigned = await resolveVerifier(raw, base.organizationId, session);
  assert(assigned.eligible && same(assigned.id, self) && !same(record.ownerEmployeeId, self)
    && !same(record.actorEmployeeId, self) && !same(record.updatedBy, base.actor.user._id), 403, 'FORBIDDEN', 'Independent assigned verifier required');
}

async function boundedHistory(query) {
  const rows = [], cursor = query.limit(10001).cursor(); let bytes = 0;
  try {
    for await (const row of cursor) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (rows.length === 10000 || bytes > 8 * 1024 * 1024) return null;
      rows.push(row);
    }
  } finally { await cursor.close(); }
  return rows;
}

// Caller must supply already authorized Goal records. Only numeric summaries leave
// this helper; private history/evidence never enter a list/detail response.
async function loadOwnSummaries(goals, session = null) {
  const result = new Map();
  for (const raw of goals) {
    if (!['unverified', 'partially_verified', 'verified'].includes(raw.verificationStatus)) continue;
    if(raw.aggregationConfig) { try { require('./progress-integration').configuration(raw); } catch(e) { if(!e.statusCode) throw e; continue; } }
    const org = raw.organizationId, goalId = raw._id;
    if (![org, goalId, raw.planId, raw.ownerEmployeeId].every(validId)) continue;
    const keyMeta = await KeyResult.find({ goalId }).select('_id organizationId planId goalId').limit(10001).session(session).lean();
    if (keyMeta.length > 10000 || keyMeta.some(k => !same(k.organizationId, org) || !same(k.planId, raw.planId))) continue;
    const keys = await KeyResult.find({ goalId, organizationId: org, planId: raw.planId }).limit(10001).session(session).lean();
    if (!keys.length || keys.length > 10000) continue;
    const keyIds = keys.map(k => k._id);
    const historyMeta = await CheckIn.find({ $or: [{ goalId }, { keyResultId: { $in: keyIds } }] })
      .select('_id goalId keyResultId organizationId planId').limit(10001).session(session).lean();
    if (historyMeta.length > 10000 || historyMeta.some(r => !same(r.goalId, goalId) || !same(r.organizationId, org)
      || !same(r.planId, raw.planId) || !keyIds.some(id => same(id, r.keyResultId)))) continue;
    const records = await boundedHistory(CheckIn.find({ goalId, organizationId: org, planId: raw.planId, keyResultId: { $in: keyIds } }).session(session).lean());
    if (!records) continue;
    const decisionMeta = await VerificationDecision.find({ $or: [{ goalId }, { checkInId: { $in: records.map(r => r._id) } }] })
      .select('_id goalId organizationId planId').limit(10001).session(session).lean();
    if (decisionMeta.length > 10000 || decisionMeta.some(d => !same(d.goalId, goalId) || !same(d.organizationId, org) || !same(d.planId, raw.planId))) continue;
    const decisions = await boundedHistory(VerificationDecision.find({ goalId, organizationId: org, planId: raw.planId }).session(session).lean());
    if (!decisions) continue;
    if (records.length > 10000 || decisions.length > 10000) continue;
    const normalized = records.map(normalizeRecord);
    const c = { organizationId: String(org), goal: { id: String(goalId), planId: String(raw.planId), ownerId: String(raw.ownerEmployeeId),
      version: raw.version, checkInRevision: raw.checkInRevision }, historyCount: records.length, verificationDecisions: decisions, definitionComplete: true,
      keyResults: keys.map(k => ({ id: String(k._id), goalId: String(k.goalId), planId: String(k.planId), organizationId: String(k.organizationId),
        title: k.title, type: k.type, baseline: k.startValue, target: k.targetValue, unit: k.unit,
        evidenceRequired: k.evidenceRequired, checkInCount: k.checkInCount, currentValue: k.currentValue,
        history: normalized.filter(r => same(r.krId, k._id)) })) };
    try {
      validateHistory(c);
      const p = projections(c.keyResults);
      if (p.verificationStatus !== raw.verificationStatus || p.verifiedProgress !== raw.verifiedProgress) continue;
      result.set(String(goalId), { ...p, keyById: new Map(p.keys.map(k => [k.id, k])) });
    } catch (error) { if (!error.statusCode) throw error; }
  }
  return result;
}
async function loadSummaries(goals, session = null) {
  const legacy = goals.filter(g => !g.aggregationMode || g.aggregationMode === 'own_key_results');
  const result = await loadOwnSummaries(legacy,session), graphs = new Map();
  for(const raw of goals.filter(g => g.aggregationMode && g.aggregationMode !== 'own_key_results')) {
    const key = String(raw.organizationId)+':'+String(raw.planId);
    if(!graphs.has(key)) {
      try { const i = require('./progress-integration'); graphs.set(key,i.effectiveGraph(await i.loadPlanGraph({ planId:raw.planId,organizationId:raw.organizationId,session }))); }
      catch(e) { if(!e.statusCode) throw e; graphs.set(key,null); }
    }
    const graph = graphs.get(key), g = graph?.goals.find(g => g.id === String(raw._id));
    if(!g) continue;
    const p = g.currentProgress, keys = g.keyResults.map(k => ({id:k.id,...require('./measurement-history').effective(k)}));
    const verificationStatus = g.effectiveVerificationStatus;
    result.set(g.id,{ reportedProgress:p.reported,verifiedProgress:p.verified,verificationIncomplete:p.verificationIncomplete,
      verificationStatus,keyById:new Map(keys.map(k => [k.id,k])),keys });
  }
  return result;
}
module.exports = { mappedPerson, resolveVerifier, authorizeMeasurementRead, loadSummaries };
