'use strict';
const mongoose = require('mongoose');
const models = {
  Goal: require('../models/goal'), GoalPlan: require('../models/goalplan'), KeyResult: require('../models/keyresult'),
  GoalCheckIn: require('../models/goalcheckin'), Organization: require('../../organization/models/organization'),
  User: require('../../auth/models/usermodel'), Employee: require('../../auth/models/employee'),
  Department: require('../../organization/models/department'), Team: require('../../organization/models/team'),
};
const { createContextLoader } = require('./create-objective.repository');
const { createAuthorizedWrite } = require('./create-objective.guard');
const { detailContext, authorizeDetailWrite } = require('./key-results.policy');
const { assertWrite, fail } = require('./key-result.validation');
const fields = '_id organizationId planId title description level ownerEmployeeId departmentId teamId parentGoalId standaloneReason status creationMode createdByEmployeeId approval aggregationMode aggregationConfig verificationIncomplete version approvalRevision currentSubmissionId approvedVersion approvedSubmissionId checkInRevision reportedProgress verifiedProgress verificationStatus';
function createDetailLoader(entities = models) {
  const loadContext = createContextLoader(entities);
  return async function loadAuthorizedDetail(actor, query, session = null) {
    const snapshot = await loadContext(actor, {}, session);
    const goal = await entities.Goal.findOne({ _id: query.goalId, organizationId: snapshot.organization._id }).select(fields).session(session).lean();
    if (!goal) fail(404, 'GOAL_UNAVAILABLE', 'Goal unavailable.');
    snapshot.Goal = await entities.Goal.find({ organizationId: snapshot.organization._id, planId: goal.planId }).select(fields).session(session).lean();
    // Authorize before reading measurement metadata. No private history is returned.
    detailContext({ ...snapshot, historyKnown: false }, query.goalId);
    snapshot.keyResults = await entities.KeyResult.find({ goalId: goal._id }).sort({ createdAt: 1, _id: 1 }).session(session).lean();
    snapshot.history = await entities.GoalCheckIn.aggregate([
      { $match: { $or: [{ goalId: goal._id }, { keyResultId: { $in: snapshot.keyResults.map(key => key._id) } }] } },
      { $group: { _id: { keyResultId: '$keyResultId', goalId: '$goalId', organizationId: '$organizationId', planId: '$planId' }, count: { $sum: 1 } } },
    ]).session(session);
    snapshot.historyKnown = true;
    snapshot.verificationMeasurements = (await require('./measurement-context').loadSummaries([goal], session)).get(String(goal._id));
    return snapshot;
  };
}
function mapDefinition(definition) {
  return { title: definition.title, type: definition.type, startValue: definition.baseline,
    targetValue: definition.target, unit: definition.unit, evidenceRequired: definition.evidenceRequired };
}
function createKeyResultsRepository({ entities = models, loadAuthorizedDetail = createDetailLoader(entities),
  withAuthorizedWrite = createAuthorizedWrite({ models: entities, loadAuthorizedContext: loadAuthorizedDetail, authorize: authorizeDetailWrite }) } = {}) {
  if (typeof loadAuthorizedDetail !== 'function' || typeof withAuthorizedWrite !== 'function') throw new TypeError('Trusted loader and guarded transaction required');
  return {
    async loadDetail(actor, goalId) { return detailContext(await loadAuthorizedDetail(actor, { goalId }), goalId); },
    async withWriteContext(actor, query, work) {
      return withAuthorizedWrite(actor, query, async (snapshot, session) => {
        if (!session || session.inTransaction?.() !== true) throw new Error('A real active transaction is required');
        const context = detailContext(snapshot, query.goalId);
        assertWrite(context, query.goalId, query.krId, query.expectedVersion);
        return work(context, async definition => {
          const g = context.goal;
          const changed = await entities.Goal.updateOne({ _id: g.id, organizationId: g.organizationId, version: query.expectedVersion,
            status: 'draft', approval: { $in: ['not_submitted', 'changes_requested', 'rejected'] }, aggregationMode: { $in: ['own_key_results','children_only','blended'] },
            currentSubmissionId: null, approvedSubmissionId: null, approvedVersion: null },
          { $inc: { version: 1 } }, { session, runValidators: true });
          if (changed.modifiedCount !== 1) fail(409, 'STALE_VERSION', 'Goal changed. Reload before editing.');
          const mapped = mapDefinition(definition);
          if (query.krId === null) {
            await entities.KeyResult.create([{ ...mapped, goalId: g.id, organizationId: g.organizationId, planId: g.planId,
              currentValue: definition.baseline, checkInCount: 0, createdBy: context.actorUserId }], { session });
          } else {
            const result = await entities.KeyResult.updateOne({ _id: query.krId, goalId: g.id, organizationId: g.organizationId, planId: g.planId },
              { $set: { ...mapped, currentValue: definition.baseline } }, { session, runValidators: true });
            if (result.matchedCount !== 1) fail(409, 'KR_UNAVAILABLE', 'Key Result changed. Reload before editing.');
          }
          return detailContext(await loadAuthorizedDetail(actor, query, session), g.id);
        });
      });
    },
  };
}
module.exports = { createKeyResultsRepository, createDetailLoader, mapDefinition };
