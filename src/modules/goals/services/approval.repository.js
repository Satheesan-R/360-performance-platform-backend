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
const { createTrustedAdapters: personalAdapters } = require('./my-goals.repository');
const { createContextLoader } = require('./create-objective.repository');
const { createAuthorizedWrite } = require('./create-objective.guard');
const { view, visible, activeOwner, membership, canAssign, validChain, name } = require('./create-objective.policy');
const { supportedGoal } = require('./key-result.validation');
const { assert, fail, same, validId, validKR, workflowReady } = require('./approval.validation');
const { authorizeAction, capabilities, recordMatches, frozenHash } = require('./approval.policy');
const oid = value => new mongoose.Types.ObjectId(String(value));
const limit = rows => assert(rows.length <= 2000, 409, 'SIZE_LIMIT', 'Complete approval workspace exceeds the supported size');
const goalFields = { organizationId: 1, planId: 1, title: 1, description: 1, level: 1, ownerEmployeeId: 1, teamId: 1,
  departmentId: 1, parentGoalId: 1, standaloneReason: 1, status: 1, creationMode: 1, createdByEmployeeId: 1,
  approval: 1, aggregationMode: 1, aggregationConfig: 1, checkInRevision: 1, version: 1, approvalRevision: 1, currentSubmissionId: 1, approvedVersion: 1, approvedSubmissionId: 1 };
function createTrustedLoaders() {
  const loadPersonal = personalAdapters().loadPersonalContext, loadSnapshot = createContextLoader(models);
  async function baseContext(auth, session) {
    const personal = await loadPersonal(auth, session);
    return { ...personal, snapshot: await loadSnapshot(auth, {}, session), storageReady: await records.storageReady() };
  }
  async function fetchGoals(base, filter, session, count = 2001) {
    const stages = readAccess.authorizedGoalStages(base.actor, { $in: base.rawPlans.map(plan => plan._id) });
    stages[0] = { $match: { $and: [stages[0].$match, filter] } };
    return models.Goal.aggregate([...stages, { $limit: count }, { $project: goalFields }]).session(session).exec();
  }
  async function person(base, employeeId, ctx, session) {
    if (!validId(employeeId)) return null;
    const employee = ctx.get('Employee', employeeId);
    if (!employee || !same(employee.organizationId, base.organizationId)) return null;
    const accounts = await models.User.find({ employee: employee._id }).select('_id employee role status').limit(2).session(session).lean();
    if (accounts.length !== 1 || accounts[0].status !== 'active' || employee.user && !same(employee.user, accounts[0]._id)) return null;
    const reverse = await models.Employee.find({ user: accounts[0]._id }).select('_id').limit(2).session(session).lean();
    if (reverse.length > 1 || reverse.length === 1 && !same(reverse[0]._id, employee._id)) return null;
    ctx.get('User', accounts[0]._id);
    return { employee, user: accounts[0] };
  }
  async function loadAuthorizedContext(auth, query, session, base = null, suppliedGoal = null) {
    base ||= await baseContext(auth, session);
    const raw = suppliedGoal || (await fetchGoals(base, { _id: oid(query.goalId) }, session, 1))[0];
    assert(raw, 404, 'UNAVAILABLE', 'Goal unavailable');
    const ancestors = [raw], seen = new Set([String(raw._id)]);
    let cursor = raw;
    for (let depth = 0; depth < 4 && validId(cursor.parentGoalId); depth++) {
      if (seen.has(String(cursor.parentGoalId))) break;
      const parent = (await fetchGoals(base, { _id: oid(cursor.parentGoalId), planId: raw.planId }, session, 1))[0];
      if (!parent) break;
      ancestors.push(parent); seen.add(String(parent._id)); cursor = parent;
    }
    const snapshot = { ...base.snapshot, Goal: ancestors }, ctx = view(snapshot);
    ctx.get('Goal', raw._id);
    const plan = ctx.get('GoalPlan', raw.planId);
    assert(plan && same(plan.organizationId, base.organizationId), 404, 'UNAVAILABLE', 'Goal unavailable');
    const owner = await person(base, raw.ownerEmployeeId, ctx, session);
    const ownerEligible = !!owner && !!membership(ctx, owner.employee, raw.level, raw);
    const actorVisible = visible(ctx, raw);
    let approver = null;
    if (owner && validId(owner.employee.managerId) && !same(owner.employee.managerId, owner.employee._id)) {
      const manager = await person(base, owner.employee.managerId, ctx, session);
      if (manager) {
        const reviewer = view({ ...snapshot, userId: manager.user._id });
        const eligible = visible(reviewer, raw);
        for (const [key, dependency] of reviewer.dependencies) ctx.dependencies.set(key, dependency);
        if (eligible) approver = { id: String(manager.employee._id), name: name(manager.employee), eligible: true, source: 'reporting_relationship' };
      }
    }
    // Only identifiers/association metadata are read for corrupt foreign KR links.
    const metadata = actorVisible ? await models.KeyResult.find({ goalId: raw._id })
      .select('_id organizationId planId goalId').session(session).lean() : [];
    const keys = actorVisible ? await models.KeyResult.find({ goalId: raw._id, organizationId: raw.organizationId, planId: raw.planId })
      .select('_id goalId planId organizationId title type startValue targetValue currentValue unit evidenceRequired checkInCount')
      .sort({ _id: 1 }).session(session).lean() : [];
    const complete = metadata.length === keys.length && metadata.every(key => same(key.organizationId, raw.organizationId) && same(key.planId, raw.planId));
    const history = actorVisible ? await models.GoalCheckIn.exists({ $or: [
      { goalId: raw._id }, { keyResultId: { $in: keys.map(key => key._id) } },
    ] }).session(session) : null;
    const keyResults = keys.map(key => ({ id: String(key._id), title: key.title, type: key.type, baseline: key.startValue,
      target: key.targetValue, unit: key.unit, evidenceRequired: key.evidenceRequired }));
    for (const key of keys) ctx.dependencies.set('KeyResult:' + key._id, { model: 'KeyResult', id: key._id });
    const submissions = actorVisible ? await records.Submission.find({ organizationId: oid(base.organizationId), goalId: raw._id }).limit(2001).session(session).lean() : [];
    limit(submissions);
    const events = submissions.length ? await records.Decision.find({ organizationId: oid(base.organizationId), goalId: raw._id,
      submissionId: { $in: submissions.map(submission => submission._id) } }).session(session).lean() : [];
    assert(new Set(events.map(event => String(event.submissionId))).size === events.length, 500, 'INCONSISTENT_DATA', 'Approval history is inconsistent');
    const goal = { id: String(raw._id), organizationId: String(raw.organizationId), planId: String(raw.planId),
      ownerId: String(raw.ownerEmployeeId), ownerName: owner ? name(owner.employee) : '', title: raw.title,
      description: raw.description || '', scope: raw.level, parentId: raw.parentGoalId == null ? null : String(raw.parentGoalId),
      status: raw.status, approval: raw.approval, aggregationMode: raw.aggregationMode, ...(raw.aggregationConfig ? { aggregationConfig: raw.aggregationConfig } : {}), version: raw.version };
    for (const field of ['approvalRevision', 'currentSubmissionId', 'approvedSubmissionId', 'approvedVersion']) {
      if (Object.hasOwn(raw, field)) goal[field] = ['currentSubmissionId', 'approvedSubmissionId'].includes(field) && raw[field] != null ? String(raw[field]) : raw[field];
    }
    const pendingSubmission = submissions.find(submission => same(submission._id, raw.currentSubmissionId)) || null;
    const unresolved = submissions.filter(submission => !events.some(event => same(event.submissionId, submission._id)));
    const stateConsistent = unresolved.length === (goal.approval === 'pending' ? 1 : 0)
      && (goal.approval !== 'pending' || same(unresolved[0]?._id, goal.currentSubmissionId));
    const context = { ...base, goal, rawGoal: raw, plan: { id: String(plan._id), organizationId: String(plan.organizationId), title: plan.name, status: plan.status },
      visible: actorVisible, supported: supportedGoal(raw) && stateConsistent, ownerEligible,
      definitionComplete: complete && typeof raw.title === 'string' && raw.title.trim().length > 0 && raw.title.length <= 160
        && typeof goal.description === 'string' && goal.description.length <= 2000,
      alignmentValid: validChain(ctx, raw, raw.planId), keyResults,
      noHistoricalCheckIns: actorVisible && complete && !history && keys.every(key => key.checkInCount === 0 && key.currentValue === key.startValue),
      approver, pendingSubmission, pendingHasTerminalEvent: pendingSubmission ? events.some(event => same(event.submissionId, pendingSubmission._id)) : false,
      submissions, events, actorUserId: String(base.actor.user._id), dependencies: [...ctx.dependencies.values()],
      activationAuthority: actorVisible && (same(raw.ownerEmployeeId, base.employeeId) || ctx.admin
        || !!owner && canAssign(ctx, raw.level, owner.employee, raw)),
      snapshotAlignmentLabel: raw.parentGoalId ? ancestors[1] && visible(ctx, ancestors[1]) ? ancestors[1].title : 'Parent unavailable'
        : raw.level === 'organization' ? 'Organization root' : 'Standalone (justification recorded)' };
    if (raw.aggregationConfig || raw.aggregationMode !== 'own_key_results') {
      context.aggregationReady = await require('./aggregation.repository').validateApprovalConfiguration(context, session);
    }
    // validChain and alignment projection may have discovered more guarded dependencies.
    context.dependencies = [...ctx.dependencies.values(), ...(context.aggregationDependencies || [])];
    const approved = submissions.find(submission => same(submission._id, goal.approvedSubmissionId));
    const approvedEvent = approved && events.find(event => same(event.submissionId, approved._id));
    context.approvedRecordValid = !!approvedEvent && approvedEvent.status === 'approved' && recordMatches(approved, context)
      && approvedEvent.version === goal.version && approvedEvent.approvalRevision === goal.approvalRevision
      && same(approvedEvent.actorEmployeeId, approved.approverEmployeeId) && !same(approvedEvent.actorEmployeeId, approved.ownerEmployeeId)
      && !same(approvedEvent.actorEmployeeId, approved.submittedByEmployeeId);
    return context;
  }
  async function loadAuthorizedWorkspace(auth) {
    return personalAdapters().withReadContext(async session => {
      const base = await baseContext(auth, session);
      const owned = await fetchGoals(base, { ownerEmployeeId: oid(base.employeeId) }, session);
      limit(owned);
      const goalStages = readAccess.authorizedGoalStages(base.actor, { $in: base.rawPlans.map(plan => plan._id) });
      const metadata = await records.Submission.aggregate([
        { $match: { organizationId: oid(base.organizationId), $or: [{ ownerEmployeeId: oid(base.employeeId) }, { approverEmployeeId: oid(base.employeeId) }] } },
        { $lookup: { from: models.Goal.collection.name, let: { target: '$goalId' }, pipeline: [
          ...goalStages, { $match: { $expr: { $eq: ['$_id', '$$target'] } } }, { $project: { _id: 1 } },
        ], as: 'authorizedGoal' } },
        { $unwind: '$authorizedGoal' }, { $limit: 2001 },
        { $project: { goalId: 1, ownerEmployeeId: 1, approverEmployeeId: 1 } },
      ]).session(session);
      limit(metadata); limit([...owned, ...metadata]);
      const ids = [...new Set(metadata.map(record => String(record.goalId)))].filter(id => !owned.some(goal => same(goal._id, id)));
      const other = ids.length ? await fetchGoals(base, { _id: { $in: ids.map(oid) } }, session) : [];
      const contexts = new Map();
      for (const raw of [...owned, ...other]) contexts.set(String(raw._id), await loadAuthorizedContext(auth, { goalId: String(raw._id) }, session, base, raw));
      const myGoals = owned.map(raw => {
        const c = contexts.get(String(raw._id)), g = c.goal, caps = capabilities(c);
        return { id: g.id, ownerId: g.ownerId, title: g.title, planTitle: c.plan.title, scope: g.scope, status: g.status,
          approval: supportedGoal(raw) ? g.approval : null, version: Number.isSafeInteger(g.version) && g.version > 0 ? g.version : null,
          approvalRevision: Number.isSafeInteger(g.approvalRevision) && g.approvalRevision >= 0 ? g.approvalRevision : null,
          planStatus: c.plan.status, currentSubmissionId: c.pendingSubmission ? g.currentSubmissionId : null, canSubmit: caps.canSubmit,
          canActivate: caps.canActivate, canViewDetails: c.visible, blocker: caps.blocker };
      });
      const selected = [];
      for (const meta of metadata) {
        const c = contexts.get(String(meta.goalId));
        if (!c?.visible) continue;
        const submission = c.submissions.find(row => same(row._id, meta._id));
        if (!submission) continue;
        const event = c.events.find(row => same(row.submissionId, submission._id));
        if (!same(submission.ownerEmployeeId, base.employeeId) && !same(submission.approverEmployeeId, base.employeeId)) continue;
        if (!event && !same(submission.ownerEmployeeId, base.employeeId) && !(same(submission._id, c.goal.currentSubmissionId)
          && c.approver?.eligible && same(c.approver.id, base.employeeId))) continue;
        selected.push({ c, submission, event });
      }
      const childIds = [...new Set(selected.flatMap(({submission:s}) => (s.snapshot.aggregationConfig?.children || []).map(x => String(x.goalId))))];
      const childRecords = childIds.length ? await fetchGoals(base,{ _id:{ $in:childIds.filter(validId).map(oid) } },session) : [];
      const visibleChildIds = new Set(childRecords.map(g => String(g._id)));
      const parentIds = [...new Set(selected.map(({ submission }) => submission.snapshot.parentId).filter(validId).map(String))];
      const parents = parentIds.length ? await fetchGoals(base, { _id: { $in: parentIds.map(oid) } }, session) : [];
      const parentCtx = view(base.snapshot);
      const visibleParents = new Set(parents.filter(parent => visible(parentCtx, parent)).map(parent => String(parent._id)));
      const submissions = selected.sort((a, b) => a.submission.submittedAt - b.submission.submittedAt || String(a.submission._id).localeCompare(String(b.submission._id))).map(({ c, submission: s, event }) => {
        assert(s.snapshot && same(s.goalId, c.goal.id) && same(s.organizationId, c.organizationId)
          && same(s.planId, c.plan.id) && same(s.snapshot.planId, c.plan.id) && same(s.ownerEmployeeId, c.goal.ownerId)
          && Array.isArray(s.snapshot.keyResults) && s.snapshot.keyResults.every(validKR) && s.contentHash === frozenHash(s), 500, 'INCONSISTENT_DATA', 'Approval snapshot is inconsistent');
        const caps = capabilities(c), current = same(s._id, c.goal.currentSubmissionId);
        return { id: String(s._id), goalId: String(s.goalId), version: s.version,
          approvalRevision: Number.isSafeInteger(c.goal.approvalRevision) && c.goal.approvalRevision >= 0 ? c.goal.approvalRevision : null,
          status: event?.status || 'pending', submittedAt: s.submittedAt.toISOString(), submittedByName: s.submittedByName,
          approverName: s.approverName, ownerId: String(s.ownerEmployeeId), submittedById: String(s.submittedByEmployeeId), approverId: String(s.approverEmployeeId),
          decisionAt: event ? event.decidedAt.toISOString() : null, reason: event?.reason || null,
          snapshot: { title: s.snapshot.title, description: s.snapshot.description, planTitle: s.snapshot.planTitle, scope: s.snapshot.scope,
            ownerName: s.snapshot.ownerName, alignmentLabel: s.snapshot.parentId && !visibleParents.has(String(s.snapshot.parentId)) ? 'Parent unavailable' : s.snapshot.alignmentLabel,
            aggregationMode: s.snapshot.aggregationMode, ...(s.snapshot.aggregationConfig ? s.snapshot.aggregationConfig.children.every(x => visibleChildIds.has(String(x.goalId))) ? { aggregationConfig: s.snapshot.aggregationConfig, snapshotVersion: s.snapshot.snapshotVersion } : { configurationUnavailable: true } : {}), keyResults: s.snapshot.keyResults.map(key => ({ title: key.title, type: key.type,
              baseline: key.baseline, target: key.target, unit: key.unit, evidenceRequired: key.evidenceRequired })) },
          canDecide: !event && current && caps.canDecide, canWithdraw: !event && current && caps.canWithdraw };
      });
      limit([...myGoals, ...submissions]);
      return { self: { id: base.employeeId, name: base.employeeName }, myGoals, submissions };
    });
  }
  return { loadAuthorizedContext, loadAuthorizedWorkspace, baseContext, fetchGoals };
}
function createApprovalRepository({ loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite, recordActivation } = {}) {
  const defaults = createTrustedLoaders();
  if (loadAuthorizedContext === undefined) loadAuthorizedContext = defaults.loadAuthorizedContext;
  if (loadAuthorizedWorkspace === undefined) loadAuthorizedWorkspace = defaults.loadAuthorizedWorkspace;
  if (withAuthorizedWrite === undefined) withAuthorizedWrite = createAuthorizedWrite({ models, loadAuthorizedContext, authorize: authorizeAction });
  if (recordActivation === undefined) recordActivation = async (context, event, session) => records.Activation.create([event], { session });
  if ([loadAuthorizedContext, loadAuthorizedWorkspace, withAuthorizedWrite, recordActivation].some(fn => typeof fn !== 'function')) throw new TypeError('Trusted approval adapters required');
  return {
    listAuthorized: loadAuthorizedWorkspace,
    async withWriteContext(auth, query, work) {
      try {
        return await withAuthorizedWrite(auth, query, async (context, session) => {
          assert(session?.inTransaction?.() === true, 503, 'WRITE_CONTEXT_UNAVAILABLE', 'An active transaction is required');
          let committed = false;
          return work(context, async change => {
            assert(!committed, 409, 'STALE_VERSION', 'Transition already persisted');
            committed = true;
            const g = context.goal;
            const changed = await models.Goal.updateOne({ _id: g.id, organizationId: context.organizationId, status: 'draft',
              version: query.input.expectedVersion, approvalRevision: query.input.expectedApprovalRevision, approval: g.approval,
              currentSubmissionId: g.currentSubmissionId, approvedVersion: g.approvedVersion, approvedSubmissionId: g.approvedSubmissionId },
            { $set: change.next }, { session, runValidators: true });
            assert(changed.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed; reload');
            if (change.submission) await records.Submission.create([change.submission], { session });
            if (change.event) await records.Decision.create([change.event], { session });
            if (change.activation) {
              await recordActivation(context, change.activation, session);
              await require('./progress-integration').recalculateAfterMutation({ context, changedIds: [g.id], session });
            }
          });
        });
      } catch (error) {
        if (error.code === 11000) fail(409, 'STALE_SUBMISSION', 'A terminal event already exists; reload');
        throw error;
      }
    },
  };
}
module.exports = { createApprovalRepository, createTrustedLoaders };
