class ObjectiveError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
const scopes = ['organization', 'department', 'team', 'individual'];
const statuses = ['draft', 'active', 'completed', 'cancelled'];
const approvals = ['not_submitted', 'pending', 'approved', 'changes_requested', 'rejected'];

function parseQuery(raw = {}, isValidId) {
  const allowed = ['search', 'planId', 'scope', 'status', 'approval', 'page', 'limit'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => !allowed.includes(key))) {
    throw new ObjectiveError(400, 'Invalid filter');
  }
  const string = (key, fallback) => {
    const value = raw[key] === undefined ? fallback : raw[key];
    if (typeof value !== 'string') throw new ObjectiveError(400, `Invalid ${key}`);
    return value;
  };
  const enumeration = (key, values) => {
    const value = string(key, 'all');
    if (!['all', ...values].includes(value)) throw new ObjectiveError(400, `Invalid ${key}`);
    return value;
  };
  const integer = (key, fallback, maximum) => {
    const value = string(key, String(fallback));
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > maximum) {
      throw new ObjectiveError(400, `Invalid ${key}`);
    }
    return Number(value);
  };
  const search = string('search', '');
  const planId = string('planId', 'all');
  if (search.length > 120 || (planId !== 'all' && !isValidId(planId))) {
    throw new ObjectiveError(400, 'Invalid search or Plan ID');
  }
  return { search: search.trim(), planId: planId === 'all' ? planId : planId.toLowerCase(),
    scope: enumeration('scope', scopes), status: enumeration('status', statuses),
    approval: enumeration('approval', [...approvals, 'unavailable']), page: integer('page', 1, 100000), limit: integer('limit', 5, 100) };
}

const progress = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
function project(row, planTitles) {
  if (!row || typeof row.id !== 'string' || !row.id || typeof row.title !== 'string'
    || typeof row.planId !== 'string' || !scopes.includes(row.scope) || !statuses.includes(row.status)) {
    throw new Error('Invalid normalized Goal record');
  }
  return { id: row.id, title: row.title, description: typeof row.description === 'string' ? row.description : '',
    planId: row.planId, planTitle: planTitles.get(row.planId) ?? null, scope: row.scope,
    ownerName: typeof row.ownerName === 'string' ? row.ownerName : null, status: row.status,
    approval: approvals.includes(row.approval) ? row.approval : null,
    reportedProgress: progress(row.reportedProgress), verifiedProgress: progress(row.verifiedProgress),
    ...(row.verificationStatus ? { verificationStatus: row.verificationStatus, ...(typeof row.verificationIncomplete === 'boolean' ? {verificationIncomplete:row.verificationIncomplete} : {}) } : {}),
    canViewDetails: row.canViewDetails === true };
}

function createObjectivesService({ repository }) {
  return { async list(actor, raw) {
    if (!actor?.user?._id) throw new ObjectiveError(401, 'Authentication required');
    if (await repository.canRead(actor) !== true) throw new ObjectiveError(403, 'Access denied');
    const query = parseQuery(raw, repository.isValidId);
    // Production repository returns database-filtered rows and complete, pre-filter counts.
    const result = await repository.listAuthorized(actor, query);
    const plans = result.plans.map((plan) => ({ id: String(plan.id), title: String(plan.title) }));
    const titles = new Map(plans.map((plan) => [plan.id, plan.title]));
    const objectives = result.objectives.map((row) => project(row, titles));
    if (new Set(objectives.map((row) => row.id)).size !== objectives.length) throw new Error('Duplicate Goal records');
    return { objectives, plans, summary: result.summary,
      pagination: { page: query.page, limit: query.limit, total: result.total },
      access: { createGoal: result.access?.assign === true, proposeGoal: result.access?.propose === true } };
  } };
}

module.exports = { ObjectiveError, parseQuery, project, createObjectivesService };
