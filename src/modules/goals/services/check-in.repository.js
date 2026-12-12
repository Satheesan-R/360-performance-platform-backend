'use strict';
const mongoose = require('mongoose');
const records = require('../models/approval-records');
const models = {
  Goal: require('../models/goal'), GoalPlan: require('../models/goalplan'), KeyResult: require('../models/keyresult'),
  GoalCheckIn: require('../models/goalcheckin'), Organization: require('../../organization/models/organization'),
  User: require('../../auth/models/usermodel'), Employee: require('../../auth/models/employee'),
  Department: require('../../organization/models/department'), Team: require('../../organization/models/team'),
};
const readAccess = require('./readaccess');
const { view, visible } = require('./create-objective.policy');
const { createTrustedAdapters } = require('./my-goals.repository');
const { withReadContext } = require('./alignment.repository');
const { createAuthorizedWrite } = require('./create-objective.guard');
const { LIMITS, authorize, validateHistory } = require('./check-in.policy');
const { assert, same, validId, businessDate, CheckInError } = require('./check-in.validation');
const oid = id => new mongoose.Types.ObjectId(String(id));
const dateOnly = value => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : null;
const iso = value => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
const { normalizeRecord: mapHistory } = require('./measurement-history');
const verification = require('../models/verification-decision');
async function storageReady() {
  if (!await records.storageReady()) return false;
  try {
    const indexes = await models.GoalCheckIn.collection.listIndexes().toArray();
    return indexes.some(index => index.unique === true && !index.partialFilterExpression && !index.sparse
      && JSON.stringify(index.key) === JSON.stringify({ keyResultId: 1, sequence: 1 }));
  } catch (error) { if (error.code === 26) return false; throw error; }
}
function createTrustedLoaders({ entities = models, clock = () => new Date(), authorizeRead = null } = {}) {
  const personal = createTrustedAdapters();
  async function baseContext(auth, session) {
    const base = await personal.loadPersonalContext(auth, session);
    const organization = await entities.Organization.findOne({ _id: base.organizationId, status: 'active' })
      .select('_id timezone status').session(session).lean();
    assert(organization, 403, 'FORBIDDEN', 'Organization context unavailable');
    return { ...base, organization, storageReady: await storageReady() };
  }
  async function fetchGoals(base, filter, session, limit = LIMITS.goals + 1) {
    const stages = readAccess.authorizedGoalStages(base.actor, { $in: base.rawPlans.map(plan => plan._id) });
    stages[0] = { $match: { $and: [stages[0].$match, ...(authorizeRead ? [] : [{ ownerEmployeeId: oid(base.employeeId) }]), filter] } };
    return entities.Goal.aggregate([...stages, { $sort: { _id: 1 } }, { $limit: limit },
      { $project: { organizationId: 1, planId: 1, title: 1, description: 1, level: 1, ownerEmployeeId: 1,
        parentGoalId: 1, departmentId: 1, teamId: 1, status: 1, approval: 1, version: 1, approvalRevision: 1,
        currentSubmissionId: 1, approvedSubmissionId: 1, approvedVersion: 1, checkInRevision: 1,
        aggregationMode: 1, aggregationConfig: 1, verificationIncomplete: 1, creationMode: 1, createdByEmployeeId: 1, owner: 1, reportedProgress: 1, verifiedProgress: 1, verificationStatus: 1 } },
    ]).session(session);
  }
  async function loadAuthorizedContext(auth, query, session, base = null, raw = null, budget = { keys: 0, history: 0, bytes: 0 }) {
    base ||= await baseContext(auth, session);
    raw ||= (await fetchGoals(base, { _id: oid(query.goalId) }, session, 1))[0];
    assert(raw && (authorizeRead || same(raw.ownerEmployeeId, base.employeeId)), 404, 'UNAVAILABLE', 'Goal unavailable');
    assert(typeof raw.title === 'string' && raw.title.trim() && raw.title.length <= 200
      && ['organization', 'department', 'team', 'individual'].includes(raw.level)
      && ['draft', 'active', 'completed', 'cancelled'].includes(raw.status),
    409, 'INCONSISTENT_DATA', 'Goal metadata requires review');
    if (authorizeRead) await authorizeRead(base, raw, query, session);
    const plan = await entities.GoalPlan.findOne({ _id: raw.planId, organizationId: base.organizationId })
      .select('_id organizationId name status startDate endDate graceDays').session(session).lean();
    assert(plan, 404, 'UNAVAILABLE', 'Goal unavailable');
    const deps = new Map();
    const dependency = (model, id) => { if (validId(id)) deps.set(model + ':' + id, { model, id }); };
    dependency('Organization', base.organizationId); dependency('GoalPlan', plan._id);
    dependency('User', base.actor.user._id); dependency('Employee', base.employeeId); dependency('Goal', raw._id);
    const ownerEmployee = await entities.Employee.findOne({ _id: raw.ownerEmployeeId, organizationId: base.organizationId })
      .select('_id organizationId firstName lastName user departmentId teamId managerId').session(session).lean();
    const unitsByModel = {};
    for (const [model, ids] of [['Department', [raw.departmentId, base.actor.employee.departmentId, ownerEmployee?.departmentId, ...(base.actor.visibleDepartmentIds || [])]],
      ['Team', [raw.teamId, base.actor.employee.teamId, ownerEmployee?.teamId, ...(base.actor.visibleTeamIds || [])]]]) {
      const units = await entities[model].find({ organizationId: base.organizationId, _id: { $in: ids.filter(validId) } })
        .select('_id organizationId status departmentId teamLeadEmployeeId headEmployeeId').session(session).lean();
      unitsByModel[model] = units;
      for (const unit of units) dependency(model, unit._id);
    }
    const detailVisible = visible(view({ organization: base.organization, userId: base.actor.user._id,
      User: [base.actor.user], Employee: [base.actor.employee, ownerEmployee].filter(Boolean), Department: unitsByModel.Department, Team: unitsByModel.Team }), raw);
    const metadata = await entities.KeyResult.find({ goalId: raw._id }).select('_id organizationId planId goalId')
      .limit(LIMITS.keys - budget.keys + 1).session(session).lean();
    budget.keys += metadata.length;
    assert(budget.keys <= LIMITS.keys, 409, 'SIZE_LIMIT', 'Complete check-in workspace exceeds the Key Result limit');
    const keys = await entities.KeyResult.find({ goalId: raw._id, organizationId: base.organizationId, planId: plan._id })
      .select('_id organizationId planId goalId title type startValue targetValue currentValue unit evidenceRequired checkInCount')
      .sort({ _id: 1 }).limit(LIMITS.keys + 1).session(session).lean();
    const keyIds = keys.map(key => key._id);
    const association = { $or: [{ goalId: raw._id }, { keyResultId: { $in: keyIds } }] };
    const historyMeta = await entities.GoalCheckIn.find(association).select('_id organizationId planId goalId keyResultId')
      .limit(LIMITS.history - budget.history + 1).session(session).lean();
    budget.history += historyMeta.length;
    assert(budget.history <= LIMITS.history, 409, 'SIZE_LIMIT', 'Complete check-in workspace exceeds the history limit');
    let historyComplete = metadata.length === keys.length && metadata.every(key => same(key.organizationId, raw.organizationId) && same(key.planId, raw.planId))
      && historyMeta.every(record => same(record.organizationId, raw.organizationId) && same(record.planId, raw.planId)
        && same(record.goalId, raw._id) && keyIds.some(id => same(id, record.keyResultId)));
    const history = [];
    const cursor = entities.GoalCheckIn.find({ organizationId: base.organizationId, planId: plan._id,
      goalId: raw._id, keyResultId: { $in: keyIds } })
      .select('_id organizationId planId goalId keyResultId ownerEmployeeId actorEmployeeId actorName updatedBy goalVersion sequence value note evidenceLinks correctsId status createdAt')
      .sort({ keyResultId: 1, sequence: 1 }).session(session).lean().cursor();
    let bytes = 0;
    try {
      for await (const record of cursor) {
        bytes += Buffer.byteLength(JSON.stringify(record));
        budget.bytes = (budget.bytes || 0) + Buffer.byteLength(JSON.stringify(record));
        assert(bytes <= LIMITS.bytes && budget.bytes <= LIMITS.bytes, 409, 'SIZE_LIMIT', 'Complete check-in history exceeds the response limit');
        history.push(mapHistory(record));
      }
    } finally { await cursor.close(); }
    historyComplete &&= history.length === historyMeta.length;
    const verificationDecisions = await verification.VerificationDecision.find({ $or: [{ goalId: raw._id }, { checkInId: { $in: history.map(r => r.id) } }] })
      .limit(LIMITS.history + 1).session(session).lean();
    assert(verificationDecisions.length <= LIMITS.history, 409, 'SIZE_LIMIT', 'Complete decision history exceeds the limit');
    const keyResults = keys.map(key => {
      dependency('KeyResult', key._id);
      return { id: String(key._id), goalId: String(key.goalId), planId: String(key.planId), organizationId: String(key.organizationId),
        title: key.title, type: key.type, baseline: key.startValue, target: key.targetValue, unit: key.unit, evidenceRequired: key.evidenceRequired,
        currentValue: key.currentValue, checkInCount: key.checkInCount, history: history.filter(r => same(r.krId, key._id)) };
    });
    const goal = { id: String(raw._id), organizationId: String(raw.organizationId), ownerId: String(raw.ownerEmployeeId),
      planId: String(raw.planId), title: raw.title, description: raw.description || '', scope: raw.level,
      parentId: raw.parentGoalId == null ? null : String(raw.parentGoalId), aggregationMode: raw.aggregationMode, ...(raw.aggregationConfig ? { aggregationConfig: raw.aggregationConfig } : {}),
      status: raw.status, approval: raw.approval, version: raw.version, approvalRevision: raw.approvalRevision,
      approvedVersion: raw.approvedVersion, approvedSubmissionId: raw.approvedSubmissionId == null ? raw.approvedSubmissionId : String(raw.approvedSubmissionId),
      currentSubmissionId: raw.currentSubmissionId == null ? raw.currentSubmissionId : String(raw.currentSubmissionId),
      checkInRevision: raw.checkInRevision, reportedProgress: raw.reportedProgress, verifiedProgress: raw.verifiedProgress };
    let submission = null, decision = null, activation = null, pendingCount = 0;
    if (base.storageReady) {
      if (validId(goal.approvedSubmissionId)) {
        submission = await records.Submission.findOne({ _id: goal.approvedSubmissionId, goalId: raw._id,
          organizationId: base.organizationId, planId: plan._id }).session(session).lean();
        decision = await records.Decision.findOne({ submissionId: goal.approvedSubmissionId, goalId: raw._id,
          organizationId: base.organizationId }).session(session).lean();
        activation = await records.Activation.findOne({ submissionId: goal.approvedSubmissionId, goalId: raw._id,
          organizationId: base.organizationId, version: raw.version }).session(session).lean();
      }
      const unresolved = await records.Submission.aggregate([
        { $match: { organizationId: oid(base.organizationId), goalId: raw._id } },
        { $lookup: { from: records.Decision.collection.name, let: { id: '$_id' }, pipeline: [
          { $match: { organizationId: oid(base.organizationId), goalId: raw._id, $expr: { $eq: ['$submissionId', '$$id'] } } },
          { $project: { _id: 1 } },
        ], as: 'terminal' } }, { $match: { terminal: { $size: 0 } } }, { $limit: 1 }, { $project: { _id: 1 } },
      ]).session(session);
      pendingCount = unresolved.length;
    }
    // Association metadata only: never return an inaccessible ancestor's ID or title.
    // Alignment alone does not configure contribution; missing/unknown metadata blocks.
    let noConfiguredAncestorContribution = true, node = raw;
    const seen = new Set([String(raw._id)]), rank = { organization: 0, department: 1, team: 2, individual: 3 };
    while (node.parentGoalId) {
      if (!validId(node.parentGoalId) || seen.has(String(node.parentGoalId)) || seen.size >= 4) { noConfiguredAncestorContribution = false; break; }
      const parent = await entities.Goal.findOne({ _id: node.parentGoalId, organizationId: base.organizationId, planId: plan._id })
        .select('_id level parentGoalId aggregationMode').session(session).lean();
      if (!parent || !(rank[parent.level] < rank[node.level]) || parent.aggregationMode !== 'own_key_results') { noConfiguredAncestorContribution = false; break; }
      dependency('Goal', parent._id); seen.add(String(parent._id)); node = parent;
    }
    let aggregationContext = null, aggregationIntegrated = false;
    try { aggregationContext = require('./progress-integration').effectiveGraph(await require('./progress-integration').loadPlanGraph({ planId:raw.planId,organizationId:base.organizationId,session })); aggregationIntegrated = true; }
    catch(error) { if(!error.statusCode) throw error; }
    const now = clock();
    let date = null;
    try { date = businessDate(now, base.organization.timezone); } catch (error) { if (!(error instanceof CheckInError)) throw error; }
    const context = { ...base, goal, rawGoal: raw, plan: { id: String(plan._id), organizationId: String(plan.organizationId),
      title: plan.name, status: plan.status, startDate: dateOnly(plan.startDate), endDate: dateOnly(plan.endDate), graceDays: plan.graceDays },
      ownerName: raw.owner ? [raw.owner.firstName, raw.owner.lastName].filter(Boolean).join(' ') : base.employeeName, keyResults, submission, decision, activation, pendingCount, now, businessDate: date, verificationDecisions, verificationSupported: await verification.storageReady(),
      visible: true, canViewDetails: detailVisible, canCheckIn: detailVisible && same(base.employeeId, raw.ownerEmployeeId), noConfiguredAncestorContribution, aggregationIntegrated, aggregationContext,
      definitionComplete: metadata.length === keys.length, historyComplete, historyCount: historyMeta.length,
      dependencies: [...deps.values()] };
    try { validateHistory(context); } catch (error) { if (!error.statusCode) throw error; context.historyComplete = false; }
    return context;
  }
  async function loadAuthorizedWorkspace(auth) {
    return withReadContext(async session => {
      const base = await baseContext(auth, session);
      const goals = await fetchGoals(base, {}, session);
      assert(goals.length <= LIMITS.goals, 409, 'SIZE_LIMIT', 'Complete check-in workspace exceeds the Goal limit');
      const contexts = [], budget = { keys: 0, history: 0, bytes: 0 };
      for (const raw of goals) contexts.push(await loadAuthorizedContext(auth, { goalId: String(raw._id) }, session, base, raw, budget));
      return { self: { id: base.employeeId, name: base.employeeName }, contexts };
    });
  }
  return { loadAuthorizedContext, loadAuthorizedWorkspace, baseContext, fetchGoals };
}
function createCheckInRepository({ entities = models, loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite, clock } = {}) {
  const defaults = createTrustedLoaders({ entities, clock });
  loadAuthorizedContext ??= defaults.loadAuthorizedContext;
  loadAuthorizedWorkspace ??= defaults.loadAuthorizedWorkspace;
  withAuthorizedWrite ??= createAuthorizedWrite({ models: entities, loadAuthorizedContext, authorize });
  assert([loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite].every(fn => typeof fn === 'function'),
    503, 'WRITE_CONTEXT_UNAVAILABLE', 'Trusted check-in adapters are required');
  return {
    listAuthorized: loadAuthorizedWorkspace,
    async withWriteContext(auth, query, work) {
      try {
        return await withAuthorizedWrite(auth, query, async (context, session) => {
          assert(session?.inTransaction?.() === true, 503, 'WRITE_CONTEXT_UNAVAILABLE', 'A real active transaction is required');
          authorize(context, query);
          let committed = false;
          return work(context, async change => {
            assert(!committed, 409, 'STALE_VERSION', 'Check-in already persisted'); committed = true;
            const g = context.goal, k = change.kr;
            const updated = await entities.Goal.updateOne({ _id: g.id, organizationId: context.organizationId,
              version: g.version, approvalRevision: g.approvalRevision, checkInRevision: g.checkInRevision,
              status: 'active', approval: 'approved', approvedVersion: g.version, approvedSubmissionId: g.approvedSubmissionId,
              currentSubmissionId: null, aggregationMode: g.aggregationMode },
            { $inc: { checkInRevision: 1 }, $set: { reportedProgress: change.reportedProgress } }, { session, runValidators: true });
            assert(updated.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed; reload before submitting');
            const key = await entities.KeyResult.updateOne({ _id: k.id, organizationId: context.organizationId,
              planId: g.planId, goalId: g.id, checkInCount: k.checkInCount, currentValue: k.currentValue },
            { $set: { currentValue: change.record.actual }, $inc: { checkInCount: 1 } }, { session, runValidators: true });
            assert(key.modifiedCount === 1, 409, 'STALE_VERSION', 'Key Result changed; reload before submitting');
            const r = change.record;
            await entities.GoalCheckIn.create([{ _id: r.id, organizationId: g.organizationId, planId: g.planId, goalId: g.id,
              keyResultId: k.id, previousValue: k.currentValue, value: r.actual, note: r.comment, sequence: r.sequence,
              updatedBy: context.actor.user._id, ownerEmployeeId: g.ownerId, actorEmployeeId: context.employeeId,
              actorName: r.actorName, goalVersion: g.version, evidenceLinks: r.evidenceLinks,
              correctsId: r.correctsId, status: 'pending', createdAt: new Date(r.submittedAt) }], { session });
            const updates = await require('./progress-integration').recalculateAfterMutation({ context,changedIds:[g.id],session });
            return updates.find(u => u.id === g.id)?.progress;
          });
        });
      } catch (error) {
        if (error.hasErrorLabel?.('UnknownTransactionCommitResult')) throw new CheckInError(503, 'UNCERTAIN_WRITE', 'Outcome is uncertain; inspect authorized history before submitting again');
        if (error.code === 11000) throw new CheckInError(409, 'STALE_SEQUENCE', 'Sequence already exists; reload authorized history');
        throw error;
      }
    },
  };
}
module.exports = { createCheckInRepository, createTrustedLoaders, storageReady, mapHistory };
