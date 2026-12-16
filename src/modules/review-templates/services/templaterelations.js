const Framework = require('../../performance-framework/models/performanceframework');
const EmploymentType = require('../../organization/models/employmenttype');
const Department = require('../../organization/models/department');
const { fail } = require('../../organization/services/validation');
const { requireScoringReady } = require('../../performance-framework/services/scoringvalidation');
const { effectiveCriteria } = require('../../performance-framework/services/scoringpreview');

async function resolveFramework(template) {
  const framework = await Framework.findOne({ _id: template.frameworkId, organizationId: template.organizationId }).lean();
  if (!framework) fail('Selected framework was not found in this organization', 404);
  return framework;
}

async function validateEmploymentTypes(template, framework) {
  const ids = template.employmentTypeIds || [];
  const applicable = (framework.applicableEmploymentTypeIds || []).map(String);
  if (applicable.length && ids.some((id) => !applicable.includes(String(id)))) fail('Template employment types must match the framework targeting');
  const effective = ids.length ? ids : applicable;
  if (effective.length && await EmploymentType.countDocuments({ _id: { $in: effective }, organizationId: template.organizationId, isActive: true }) !== effective.length) {
    fail('Employment types must exist, be active and belong to this organization');
  }
}

async function employmentTypeLookup(ids, organizationId) {
  if (!ids.length) return new Map();
  const types = await EmploymentType.find({ _id: { $in: ids }, organizationId })
    .select('name code isActive').lean();
  return new Map(types.map((type) => [String(type._id), type]));
}

async function validateDepartments(template) {
  const ids = template.departmentIds || [];

  if (!ids.length) {
    return;
  }

  const count = await Department.countDocuments({
    _id: { $in: ids },
    organizationId: template.organizationId,
    status: 'active',
  });

  if (count !== ids.length) {
    fail('Departments must exist, be active and belong to this organization');
  }
}

function withCoreSection(sections, framework) {
  const manual = (sections || []).filter((section) => !section.core);
  if (framework.coreWeight === undefined) return manual;
  const ids = (framework.competencies || []).filter((item) => item.core).map((item) => String(item._id));
  const existing = (sections || []).find((section) => section.core);
  const departmental = manual.map((section) => ({
    ...section, competencyIds: (section.competencyIds || []).filter((id) => !ids.includes(String(id))),
  })).filter((section) => section.competencyIds.length || section.kpiIds?.length || section.questions?.length || section.allowComments !== false);
  return [{
    ...(existing?._id ? { _id: existing._id } : {}),
    core: true, title: 'Core (General) Performance', competencyIds: ids, kpiIds: [],
    questions: [], required: true, allowComments: false, commentsRequired: false, evidenceRequired: false,
  }, ...departmental];
}

function templateCriteria(template, framework) {
  const selected = new Set((template.sections || []).flatMap((section) =>
    [...(section.competencyIds || []), ...(section.kpiIds || [])].map(String)));
  const criteria = effectiveCriteria(framework, selected);
  if (framework.coreWeight === undefined && criteria.some((item) => item.effectiveWeight > 0 && !selected.has(item.criterionId))) fail('Include every positively weighted framework criterion before activating the template');
  return criteria;
}

function validateCriteria(template, framework) {
  for (const section of template.sections || []) {
    for (const [field, kind] of [['competencyIds', 'competencies'], ['kpiIds', 'kpis']]) {
      for (const id of section[field] || []) {
        if (!(framework[kind] || []).some((item) => String(item._id) === String(id) && (item.status || 'active') === 'active')) fail(`Selected ${kind} must be active and belong to the selected framework`);
      }
    }
  }
}

function requireTemplateReady(template, framework) {
  if (framework.status !== 'active') fail('Activate the selected framework before activating the template');
  requireScoringReady(framework);
  if (!template.sections?.length) fail('Add at least one section before activating the template');
  validateCriteria(template, framework);
  if (framework.coreWeight !== undefined) {
    const core = template.sections.filter((section) => section.core);
    const ids = (framework.competencies || []).filter((item) => item.core).map((item) => String(item._id));
    if (core.length !== 1 || !core[0].required || ids.length !== core[0].competencyIds.length ||
        ids.some((id) => !core[0].competencyIds.some((selected) => String(selected) === id))) {
      fail('Save the template to include the required Core (General) Performance section');
    }
  }
  for (const section of template.sections) {
    if (!section.competencyIds?.length && !section.kpiIds?.length && !section.questions?.length && section.allowComments === false) fail('Each active template section needs criteria, questions or a comment field');
  }
  const criteria = templateCriteria(template, framework);
  if (framework.departmentalWeights) {
    const required = new Set(template.sections.filter((section) => section.required)
      .flatMap((section) => [...section.competencyIds, ...section.kpiIds].map(String)));
    if (criteria.some((item) => item.effectiveWeight > 0 && !required.has(item.criterionId))) {
      fail('Put all positively weighted criteria in required sections');
    }
  }
}

function frameworkForTemplate(template) {
  if (!template.frameworkSnapshot) return null;
  return { ...template.frameworkSnapshot, _id: template.frameworkId, organizationId: template.organizationId, __v: template.frameworkVersion, status: 'active' };
}

module.exports = {
  resolveFramework,
  withCoreSection,
  templateCriteria,
  validateEmploymentTypes,
  employmentTypeLookup,
  validateDepartments,
  validateCriteria,
  requireTemplateReady,
  frameworkForTemplate,
};
