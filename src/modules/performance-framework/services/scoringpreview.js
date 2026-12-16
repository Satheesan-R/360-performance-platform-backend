const { fail } = require('../../organization/services/validation');
const { requireScoringReady } = require('./scoringvalidation');

function effectiveCriteria(framework, selectedIds) {
  requireScoringReady(framework);
  const activeCompetencies = (framework.competencies || []).filter((item) => (item.status || 'active') === 'active');
  const competencies = activeCompetencies.filter((item) => !item.core);
  const kpis = (framework.kpis || []).filter((item) => (item.status || 'active') === 'active');
  const competencyShare = competencies.reduce((sum, item) => sum + item.weight, 0);
  const departmental = [
    ...competencies.map((item) => {
      const categoryTotal = competencies.filter((other) => other.category === item.category).reduce((sum, other) => sum + other.weight, 0);
      const effectiveWeight = categoryTotal > 0 ? competencyShare * framework.categoryWeights[item.category] / 100 * item.weight / categoryTotal : 0;
      return { criterionId: String(item._id), type: 'competency', name: item.name, category: item.category, weight: item.weight, effectiveWeight };
    }),
    ...kpis.map((item) => ({ criterionId: String(item._id), type: 'kpi', name: item.name, weight: item.weight, effectiveWeight: item.weight })),
  ];
  if (framework.coreWeight === undefined) return departmental;
  if (framework.departmentalWeights) {
    const selected = departmental.filter((item) => !selectedIds || selectedIds.has(item.criterionId));
    const budgets = framework.departmentalWeights;
    const departmentalWeight = 100 - framework.coreWeight;
    const weighted = Object.entries(budgets).flatMap(([group, share]) => {
      const groupItems = selected.filter((item) => (item.category || 'kpi') === group);
      const total = groupItems.reduce((sum, item) => sum + item.weight, 0);
      if (departmentalWeight > 0 && share > 0 && total === 0) fail('Select a positively weighted ' + group + ' criterion');
      return groupItems.map((item) => ({ ...item, effectiveWeight: total > 0 ? item.weight / total * share / 100 * departmentalWeight : 0 }));
    });
    const core = activeCompetencies.filter((item) => item.core);
    return [
      ...core.map((item) => ({ criterionId: String(item._id), type: 'competency', name: item.name, category: item.category, weight: item.weight, effectiveWeight: framework.coreWeight / core.length })),
      ...weighted,
    ];
  }
  const selected = selectedIds ? departmental.filter((item) => selectedIds.has(item.criterionId)) : departmental;
  const total = selected.reduce((sum, item) => sum + item.effectiveWeight, 0);
  const departmentalWeight = 100 - framework.coreWeight;
  if (departmentalWeight > 0 && total === 0) fail('Select at least one positively weighted departmental criterion');
  const core = activeCompetencies.filter((item) => item.core);
  return [
    ...core.map((item) => ({ criterionId: String(item._id), type: 'competency', name: item.name, category: item.category, weight: item.weight, effectiveWeight: framework.coreWeight / core.length })),
    ...selected.map((item) => ({ ...item, effectiveWeight: total ? item.effectiveWeight * departmentalWeight / total : 0 })),
  ];
}

function preview(framework, reviewerRatings) {
  const criteria = effectiveCriteria(framework);
  const result = { criteria, totalEffectiveWeight: criteria.reduce((sum, item) => sum + item.effectiveWeight, 0),
    enabledReviewers: framework.enabledReviewers, reviewerWeights: framework.reviewerWeights,
    ratingScale: framework.ratingScale, sample: null };
  if (reviewerRatings === undefined) return result;
  if (!reviewerRatings || typeof reviewerRatings !== 'object' || Array.isArray(reviewerRatings)) fail('reviewerRatings must be an object');
  const enabled = framework.enabledReviewers;
  if (Object.keys(reviewerRatings).some((role) => !enabled.includes(role))) fail('Ratings may only be supplied for enabled reviewers');
  const contributions = {};
  let score = 0;
  for (const role of enabled) {
    const ratings = reviewerRatings[role];
    if (!ratings || typeof ratings !== 'object' || Array.isArray(ratings)) fail(`Provide criterion ratings for ${role}`);
    if (Object.keys(ratings).some((key) => !criteria.some((item) => item.criterionId === key))) fail('Ratings contain an unknown or inactive criterion');
    let reviewerScore = 0;
    for (const item of criteria) {
      const rating = ratings[item.criterionId];
      if (item.effectiveWeight === 0 && rating === undefined) continue;
      if (!Number.isInteger(rating) || rating < framework.ratingScale.min || rating > framework.ratingScale.max) fail(`Rating for ${role}/${item.criterionId} must be a level in the selected scale`);
      reviewerScore += rating * item.effectiveWeight / 100;
    }
    contributions[role] = reviewerScore;
    score += reviewerScore * framework.reviewerWeights[role] / 100;
  }
  result.sample = { score, normalizedPercent: (score - framework.ratingScale.min) / (framework.ratingScale.max - framework.ratingScale.min) * 100, reviewerScores: contributions };
  return result;
}

module.exports = { effectiveCriteria, preview };
