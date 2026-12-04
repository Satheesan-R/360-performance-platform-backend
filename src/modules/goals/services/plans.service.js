const STATUSES = ['draft', 'active', 'closed', 'archived'];
const { validateCreate } = require('./create-plan.validation');
class PlanError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function parseQuery(query = {}) {
  const search = query.search === undefined ? '' : query.search;
  const status = query.status === undefined ? 'all' : query.status;
  if (typeof search !== 'string' || search.length > 120 || !['all', ...STATUSES].includes(status)) {
    throw new PlanError(400, 'Invalid filter');
  }
  const integer = (value, fallback, max) => {
    if (value === undefined) return fallback;
    if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value))
      || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > max) {
      throw new PlanError(400, 'Invalid pagination');
    }
    return Number(value);
  };
  return { search: search.trim(), status, page: integer(query.page, 1, 100000), limit: integer(query.limit, 6, 100) };
}

function project(plan, detail = false) {
  if (!STATUSES.includes(plan.status)) throw new Error('Unmapped Plan status');
  const row = { id: String(plan.id), title: plan.title, description: plan.description ?? '',
    startDate: plan.startDate, endDate: plan.endDate, status: plan.status,
    visibleObjectives: Number.isSafeInteger(plan.visibleObjectives) && plan.visibleObjectives >= 0 ? plan.visibleObjectives : null,
    canViewDetails: plan.canViewDetails === true };
  return detail ? { ...row,
    approvalRequired: typeof plan.approvalRequired === 'boolean' ? plan.approvalRequired : null,
    graceDays: Number.isSafeInteger(plan.graceDays) && plan.graceDays >= 0 ? plan.graceDays : null,
    version: Number.isSafeInteger(plan.version) && plan.version >= 0 ? plan.version : null } : row;
}

function createPlansService(repository) {
  return {
    async create(actor, body) {
      if (!actor) throw new PlanError(401, 'Authentication required');
      if ((await repository.canCreate(actor)) !== true) throw new PlanError(403, 'Plan creation is not permitted');
      const input = validateCreate(body);
      const plan = await repository.insertDraft(actor, input);
      return project(plan, true);
    },
    async list(actor, rawQuery) {
      if (!actor) throw new PlanError(401, 'Authentication required');
      const query = parseQuery(rawQuery);
      const result = await repository.listAuthorized(actor, query);
      return { plans: result.plans.map((plan) => project(plan)), summary: result.summary,
        pagination: { page: query.page, limit: query.limit, total: result.total },
        access: { createPlan: (await repository.canCreate(actor)) === true } };
    },
    async detail(actor, id) {
      if (!actor) throw new PlanError(401, 'Authentication required');
      if (typeof id !== 'string' || !repository.isValidId(id)) throw new PlanError(400, 'Invalid Plan identifier');
      const canonicalId = id.toLowerCase();
      const plan = await repository.findAuthorized(actor, canonicalId);
      if (!plan || String(plan.id) !== canonicalId || plan.canViewDetails !== true) throw new PlanError(404, 'Plan unavailable');
      return project(plan, true);
    },
  };
}

module.exports = { createPlansService, parseQuery, PlanError };
