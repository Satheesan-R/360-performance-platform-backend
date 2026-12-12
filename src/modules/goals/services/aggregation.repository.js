'use strict';

const mongoose = require('mongoose');
const {
  assert,
  same,
  identifier,
  CheckInError,
  validId
} = require('./check-in.validation');
const {
  view,
  visible,
  activeOwner,
  membership,
  canAssign
} = require('./create-objective.policy');
const {
  createAuthorizedWrite
} = require('./create-objective.guard');
const {
  withReadContext
} = require('./alignment.repository');
const {
  authorize
} = require('./aggregation.policy');
const integration = require('./progress-integration');
const engine = require('./aggregation-engine');
const audit = require('../models/aggregation-change');
const models = {
  Goal: require('../models/goal'),
  GoalPlan: require('../models/goalplan'),
  KeyResult: require('../models/keyresult'),
  Organization: require('../../organization/models/organization'),
  User: require('../../auth/models/usermodel'),
  Employee: require('../../auth/models/employee'),
  Department: require('../../organization/models/department'),
  Team: require('../../organization/models/team')
};
function createTrustedLoaders() {
  const approval = require('./approval.repository').createTrustedLoaders();
  async function loadAuthorizedContext(actor, query, session) {
    identifier(query.goalId);
    const c = await approval.loadAuthorizedContext(actor, query, session);
    assert(c.visible && c.supported, 404, 'UNAVAILABLE', 'Goal unavailable');
    const graph = integration.effectiveGraph(await integration.loadPlanGraph({
      planId: c.goal.planId,
      organizationId: c.organizationId,
      session
    }));
    const g = graph.goals.find(g => g.id === c.goal.id),
      ctx = view({
        ...c.snapshot,
        Goal: graph.goals.map(g => g.raw)
      });
    const owner = activeOwner(ctx, g.ownerId);
    const authority = !!owner && !!membership(ctx, owner, g.scope, g.raw) && (ctx.admin || canAssign(ctx, g.scope, owner, g.raw) || g.scope !== 'organization' && same(owner._id, ctx.employee._id));
    const children = graph.goals.filter(ch => ch.parentId === g.id).map(ch => {
      const authorized = visible(ctx, ch.raw),
        employee = authorized && activeOwner(ctx, ch.ownerId);
      const member = !!employee && !!membership(ctx, employee, ch.scope, ch.raw);
      return {
        ...ch,
        authorized,
        canContribute: authorized && member && engine.validEdge(g, ch) && ['active', 'completed'].includes(ch.status) && ch.approval === 'approved'
      };
    });
    g.currentSubmissionId = c.goal.currentSubmissionId;
    g.approvedSubmissionId = c.goal.approvedSubmissionId;
    g.approvedVersion = c.goal.approvedVersion;
    return {
      ...c,
      goal: g,
      graph,
      canConfigure: authority,
      storageReady: await audit.storageReady(),
      historyComplete: true,
      noCheckIns: g.checkInRevision === 0 && g.keyResults.every(k => !k.history.length && k.checkInCount === 0),
      childrenComplete: true,
      definitionValid: c.definitionComplete && c.ownerEligible && c.alignmentValid,
      children,
      dependencies: [...new Map([...c.dependencies, ...ctx.dependencies.values()].map(d => [d.model + ':' + d.id, d])).values()]
    };
  }
  return {
    loadAuthorizedContext
  };
}
function createAggregationRepository({
  Goal = models.Goal,
  Audit = audit.AggregationChange,
  loadAuthorizedContext,
  withAuthorizedWrite
} = {}) {
  loadAuthorizedContext ??= createTrustedLoaders().loadAuthorizedContext;
  withAuthorizedWrite ??= createAuthorizedWrite({
    models,
    loadAuthorizedContext,
    authorize
  });
  return {
    getContext: (actor, id) => withReadContext(session => loadAuthorizedContext(actor, {
      goalId: identifier(id)
    }, session)),
    async withWriteContext(actor, id, work, input) {
      const query = {
        goalId: identifier(id),
        input
      };
      try {
        return await withAuthorizedWrite(actor, query, async (c, session) => {
          assert(session?.inTransaction?.() === true, 503, 'WRITE_CONTEXT_UNAVAILABLE', 'Active guarded transaction required');
          let saved = false;
          return work(c, async ({
            goal: g,
            configuration,
            version,
            audit: change
          }) => {
            assert(!saved, 409, 'STALE_VERSION', 'Configuration already saved');
            saved = true;
            assert(configuration.children.every(x => validId(x.goalId)), 400, 'INVALID_CONFIG', 'Valid child Goal IDs required');
            const updated = await Goal.updateOne({
              _id: g.id,
              organizationId: c.organizationId,
              planId: g.planId,
              status: 'draft',
              version: g.version,
              approvalRevision: g.approvalRevision,
              checkInRevision: g.checkInRevision,
              approval: g.approval,
              currentSubmissionId: null,
              approvedSubmissionId: null,
              approvedVersion: null
            }, {
              $set: {
                aggregationMode: configuration.mode,
                aggregationConfig: configuration,
                version,
                approval: 'not_submitted',
                currentSubmissionId: null,
                approvedSubmissionId: null,
                approvedVersion: null,
                reportedProgress: 0,
                verifiedProgress: null,
                verificationIncomplete: true
              }
            }, {
              session,
              runValidators: true
            });
            assert(updated.modifiedCount === 1, 409, 'STALE_VERSION', 'Goal changed');
            await Audit.create([{
              goalId: g.id,
              organizationId: c.organizationId,
              planId: g.planId,
              actorEmployeeId: c.employeeId,
              actorUserId: c.actorUserId,
              fromVersion: change.fromVersion,
              toVersion: change.toVersion,
              previous: change.previous,
              proposed: change.proposed,
              reason: change.reason,
              createdAt: new Date(change.createdAt)
            }], {
              session
            });
          });
        });
      } catch (e) {
        if (e.hasErrorLabel?.('UnknownTransactionCommitResult')) throw new CheckInError(503, 'UNCERTAIN_WRITE', 'Inspect authorized configuration before retrying');
        if (e.code === 11000) throw new CheckInError(409, 'STALE_VERSION', 'Configuration already changed');
        throw e;
      }
    }
  };
}
async function validateApprovalConfiguration(c, session) {
  try {
    const graph = await integration.loadPlanGraph({
      planId: c.goal.planId,
      organizationId: c.organizationId,
      session
    });
    const parent = graph.goals.find(g => g.id === c.goal.id),
      ctx = view({
        ...c.snapshot,
        Goal: graph.goals.map(g => g.raw)
      });
    const children = graph.goals.filter(g => g.parentId === parent.id).map(g => {
      const authorized = visible(ctx, g.raw),
        owner = authorized && activeOwner(ctx, g.ownerId);
      return {
        ...g,
        authorized,
        canContribute: !!owner && !!membership(ctx, owner, g.scope, g.raw)
      };
    });
    engine.validateProposal(parent, parent.configuration, children);
    c.aggregationDependencies = [...ctx.dependencies.values()];
    return true;
  } catch (e) {
    if (!e.statusCode) throw e;
    return false;
  }
}
module.exports = {
  createAggregationRepository,
  createTrustedLoaders,
  validateApprovalConfiguration
};
