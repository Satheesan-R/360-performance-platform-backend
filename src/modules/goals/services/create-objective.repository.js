const mongoose = require('mongoose');
const models = {
  Goal: require('../models/goal'), GoalPlan: require('../models/goalplan'),
  User: require('../../auth/models/usermodel'), Employee: require('../../auth/models/employee'),
  Organization: require('../../organization/models/organization'),
  Department: require('../../organization/models/department'), Team: require('../../organization/models/team'),
};
const { createAuthorizedWrite } = require('./create-objective.guard');
const { fail } = require('./validation');

function createContextLoader(entities = models) {
  return async function loadAuthorizedContext(actor, query, session = null) {
    if (!actor || actor.purpose || !mongoose.isObjectIdOrHexString(actor.id)) fail('Login required', 401);
    // Sequential queries are intentional: parallel operations on a transaction's
    // session are unsupported. No auth role, tenant or Employee ID comes from input.
    const user = await entities.User.findById(actor.id).select('_id employee role status').session(session).lean();
    if (!user || user.status !== 'active') fail('Account unavailable', 401);
    const organization = await entities.Organization.findOne({ singletonKey: 'company' }).select('_id status').session(session).lean();
    if (!organization) fail('Set up the organization before managing goals', 409);
    if (organization.status !== 'active') fail('Organization is unavailable', 403);
    const filter = { organizationId: organization._id };
    const Employee = await entities.Employee.find(filter)
      .select('_id organizationId firstName lastName user departmentId teamId managerId').session(session).lean();
    const employee = Employee.find((row) => String(row._id) === String(user.employee));
    if (!employee || employee.user && String(employee.user) !== String(user._id)) fail('Employee company identity unavailable', 403);
    const User = await entities.User.find({ employee: { $in: Employee.map((row) => row._id) } })
      .select('_id employee role status').session(session).lean();
    const Department = await entities.Department.find(filter).select('_id organizationId name status headEmployeeId').session(session).lean();
    const Team = await entities.Team.find(filter).select('_id organizationId name status departmentId teamLeadEmployeeId').session(session).lean();
    const GoalPlan = await entities.GoalPlan.find(filter).select('_id organizationId name status').session(session).lean();
    const Goal = query.planId ? await entities.Goal.find({ ...filter, planId: query.planId })
      .select('_id organizationId planId title level ownerEmployeeId departmentId teamId parentGoalId standaloneReason status')
      .session(session).lean() : [];
    return { organization, userId: user._id, User, Employee, Department, Team, GoalPlan, Goal };
  };
}
function mapDraftToSchema(draft) {
  return { organizationId: draft.organizationId, planId: draft.planId, title: draft.title, description: draft.description,
    level: draft.scope, ownerEmployeeId: draft.ownerId, departmentId: draft.departmentId, teamId: draft.teamId,
    parentGoalId: draft.parentId, standaloneReason: draft.standaloneReason, createdBy: draft.createdByUserId,
    createdByEmployeeId: draft.createdByEmployeeId, creationMode: draft.creationMode,
    historySequence:0,historyCoverage:'complete',historyInitializedAt:new Date(),
    status: 'draft', approval: 'not_submitted', aggregationMode: 'own_key_results',
    aggregationConfig: require('./aggregation-engine').ownConfig(), verificationIncomplete: true,
    reportedProgress: 0, verifiedProgress: null, version: 1, approvalRevision: 0, checkInRevision: 0,
    completionRevision:0,currentCompletionRequestId:null,confirmedCompletionId:null,completedAt:null,
    currentSubmissionId: null, approvedSubmissionId: null, approvedVersion: null };
}
const loadAuthorizedContext = createContextLoader();
const withAuthorizedWrite = createAuthorizedWrite({ models, loadAuthorizedContext });
function createObjectiveRepository({ Goal = models.Goal, loadContext = loadAuthorizedContext,
  guardedWrite = withAuthorizedWrite, mapper = mapDraftToSchema } = {}) {
  if (typeof Goal?.create !== 'function' || [loadContext, guardedWrite, mapper].some((fn) => typeof fn !== 'function')) {
    throw new TypeError('Existing Goal model, trusted loader, write guard and mapper required');
  }
  return { loadContext,
    withWriteContext(actor, query, work) {
      return guardedWrite(actor, query, async (snapshot, session) => {
        if (!session) throw new Error('Guarded Goal insert requires a transaction session');
        return work(snapshot, async (draft) => {
          const [doc] = await Goal.create([mapper(draft)], { session });
          return { id: String(doc._id) };
        });
      });
    } };
}
module.exports = { createObjectiveRepository, createContextLoader, loadAuthorizedContext, mapDraftToSchema };
