const Framework = require('../models/performanceframework');
const Organization = require('../../organization/models/organization');
const EmploymentType = require('../../organization/models/employmenttype');
const User = require('../../auth/models/usermodel');
const { fail, objectId, pagination } = require('../../organization/services/validation');
const { scoringSummary, requireValidWeights } = require('./criteriavalidation');
const { versionFilter } = require('./criterionservice');
const { requireScoringReady, scoringStatus } = require('./scoringvalidation');

const { createCoreCompetencies } = require('./corecompetencies');

const statuses = ['draft', 'active', 'archived'];
const allowed = ['name', 'description', 'applicableEmploymentTypeIds', 'applicableJobRoles', 'status', 'enableCoreCompetencies', 'coreWeight', 'departmentalWeights'];
const populate = [
  { path: 'applicableEmploymentTypeIds', select: 'name code isActive' },
  { path: 'createdBy', select: 'email role' },
];

function parseFields(body, create = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('A JSON object is required');
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) fail(`Unknown fields: ${unknown.join(', ')}`);
  if (!Object.keys(body).length) fail('At least one field is required');
  const data = {};
  if (Object.hasOwn(body, 'departmentalWeights')) {
    const weights = body.departmentalWeights;
    const groups = ['technical', 'behavioral', 'kpi'];
    if (!weights || typeof weights !== 'object' || Array.isArray(weights) ||
        Object.keys(weights).length !== groups.length ||
        groups.some((key) => !Number.isFinite(weights[key]) || weights[key] < 0 || weights[key] > 100) ||
        Math.abs(groups.reduce((total, key) => total + weights[key], 0) - 100) >= 0.000001) {
      fail('Technical, Behavioral, and KPI weights must total 100%');
    }
    data.departmentalWeights = weights;
  }
  if (Object.hasOwn(body, 'coreWeight')) {
    if (typeof body.coreWeight !== 'number' || !Number.isFinite(body.coreWeight) || body.coreWeight < 0 || body.coreWeight > 100) fail('Core weight must be between 0 and 100');
    data.coreWeight = body.coreWeight;
  }
  if (Object.hasOwn(body, 'enableCoreCompetencies')) {
    if (create || body.enableCoreCompetencies !== true) fail('Core competency migration is an explicit update');
    data.enableCoreCompetencies = true;
  }
  for (const key of ['name', 'description']) {
    if (Object.hasOwn(body, key)) {
      if (typeof body[key] !== 'string') fail(`${key} must be text`);
      data[key] = body[key].trim();
      if (data[key].length > (key === 'description' ? 2000 : 200)) fail(`${key} is too long`);
    }
  }
  if ((create || Object.hasOwn(data, 'name')) && !data.name) fail('name is required');
  if (Object.hasOwn(body, 'status')) {
    if (!statuses.includes(body.status)) fail('status must be draft, active or archived');
    data.status = body.status;
  }
  for (const key of ['applicableEmploymentTypeIds', 'applicableJobRoles']) {
    if (!Object.hasOwn(body, key)) continue;
    if (!Array.isArray(body[key]) || body[key].length > 100) fail(`${key} must be an array of at most 100 items`);
    data[key] = body[key].map((value) => {
      if (key === 'applicableEmploymentTypeIds') return objectId(value, key).toLowerCase();
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) fail('Job roles must be non-empty text up to 200 characters');
      return value.trim();
    });
    if (new Set(data[key].map((value) => value.toLowerCase())).size !== data[key].length) fail(`${key} must not contain duplicates`);
  }
  return data;
}

async function company() {
  const organization = await Organization.findOne({ singletonKey: 'company' });
  if (!organization) fail('Set up the organization before managing performance frameworks', 409);
  return organization;
}

async function validateEmploymentTypes(ids, organizationId) {
  if (!ids || !ids.length) return;
  const count = await EmploymentType.countDocuments({ _id: { $in: ids }, organizationId, isActive: true });
  if (count !== ids.length) fail('Applicable employment types must exist, be active and belong to this organization');
}

function overview(record) {
  const data = typeof record.toObject === 'function' ? record.toObject() : record;
  const applicableEmploymentTypes = (data.applicableEmploymentTypeIds || []).filter((type) => type?.name);
  return { ...data, applicableEmploymentTypes, competencies: data.competencies || [], kpis: data.kpis || [], ...scoringSummary(data), ratingScale: data.ratingScale ?? null, scoringValidation: scoringStatus(data) };
}

async function createFramework(body, userId) {
  const data = parseFields(body, true);
  if (data.status === 'active') requireValidWeights({ competencies: [], kpis: [] });
  objectId(userId, 'createdBy');
  const organization = await company();
  if (!await User.exists({ _id: userId, status: 'active', role: { $in: ['hr', 'admin'] } })) {
    fail('An active HR or admin account is required', 403);
  }
  await validateEmploymentTypes(data.applicableEmploymentTypeIds, organization._id);
  const framework = await Framework.create({ ...data, coreWeight: data.coreWeight ?? 50, competencies: createCoreCompetencies(), organizationId: organization._id, createdBy: userId });
  await framework.populate(populate);
  return overview(framework);
}

async function getFramework(id) {
  objectId(id, 'frameworkId');
  const organization = await company();
  const framework = await Framework.findOne({ _id: id, organizationId: organization._id }).populate(populate).lean();
  if (!framework) fail('Performance framework was not found', 404);
  return overview(framework);
}

async function updateFramework(id, body) {
  objectId(id, 'frameworkId');
  const data = parseFields(body);
  const organization = await company();
  const existing = await Framework.findOne({ _id: id, organizationId: organization._id }).lean();
  if (!existing) fail('Performance framework was not found', 404);
  if (Object.hasOwn(data, 'applicableEmploymentTypeIds') || (data.status === 'active' && existing.status !== 'active')) {
    await validateEmploymentTypes(data.applicableEmploymentTypeIds ?? existing.applicableEmploymentTypeIds, organization._id);
  }
  if (data.enableCoreCompetencies) {
    delete data.enableCoreCompetencies;
    const defaults = createCoreCompetencies();
    const savedCore = (existing.competencies || []).filter((item) => item.core);
    const currentNames = new Set(savedCore.map((item) => item.name));
    if (savedCore.length !== defaults.length || defaults.some((item) => !currentNames.has(item.name))) {
      if (existing.status !== 'draft') fail('Move the framework to draft before enabling core competencies', 409);
      data.coreWeight ??= existing.coreWeight ?? 50;
      const competencies = [...(existing.competencies || [])];
      const previousNames = new Map([
        ['Accountability & Ownership', 'Accountability'],
        ['Collaboration & Teamwork', 'Teamwork'],
        ['Communication Skills', 'Communication'],
        ['Problem Solving Skills', 'Problem Solving'],
      ]);
      for (const core of defaults) {
        const previousName = previousNames.get(core.name);
        let index = competencies.findIndex((item) =>
          item.core && (item.name === core.name || item.name === previousName));
        if (index < 0 && existing.coreWeight === undefined) {
          index = competencies.findIndex((item) => item.category === 'behavioral' &&
            item.name.toLowerCase() === core.name.toLowerCase());
        }
        if (index < 0) competencies.push(core);
        else competencies[index] = { ...competencies[index], ...core };
      }
      // Keep existing IDs for the four renamed areas and order the core list consistently.
      const updatedCore = defaults.map(({ name }) => competencies.find((item) => item.core && item.name === name));
      competencies.splice(0, competencies.length, ...updatedCore, ...competencies.filter((item) => !item.core));
      if (competencies.length > 100) fail('A framework can contain at most 100 competencies');
      data.competencies = competencies;
    }
  }
  if (data.coreWeight !== undefined && existing.coreWeight === undefined && !data.competencies) fail('Enable core competencies before configuring core weight');
  if (data.departmentalWeights && existing.coreWeight === undefined && !data.competencies) fail('Enable core competencies before configuring departmental groups');
  if (!Object.keys(data).length) return overview(existing);
  if ((data.status || existing.status) === 'active') requireScoringReady({ ...existing, ...data });
  const framework = await Framework.findOneAndUpdate(versionFilter(existing), { $set: data, $inc: { __v: 1 } }, { new: true, runValidators: true }).populate(populate);
  if (!framework) fail('Framework changed while saving. Reload and try again', 409);
  return overview(framework);
}

async function listFrameworks(query) {
  const { page, limit } = pagination(query);
  const organization = await company();
  const filter = { organizationId: organization._id };
  if (query.status !== undefined) {
    if (!statuses.includes(query.status)) fail('status must be draft, active or archived');
    filter.status = query.status;
  }
  if (query.employmentTypeId !== undefined) filter.applicableEmploymentTypeIds = objectId(query.employmentTypeId, 'employmentTypeId');
  if (query.search !== undefined) {
    if (typeof query.search !== 'string' || query.search.length > 200) fail('search must be text up to 200 characters');
    const escaped = query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = ['name', 'description', 'applicableJobRoles'].map((key) => ({ [key]: { $regex: escaped, $options: 'i' } }));
  }
  const [frameworks, total] = await Promise.all([
    Framework.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).populate(populate).lean(),
    Framework.countDocuments(filter),
  ]);
  return { frameworks: frameworks.map(overview), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

async function getSummary() {
  const organization = await company();
  const counts = await Promise.all(statuses.map((status) => Framework.countDocuments({ organizationId: organization._id, status })));
  return { total: counts.reduce((sum, count) => sum + count, 0), draft: counts[0], active: counts[1], archived: counts[2] };
}

module.exports = { createFramework, getFramework, updateFramework, listFrameworks, getSummary, parseFields };
