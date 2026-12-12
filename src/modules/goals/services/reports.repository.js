'use strict';

const mongoose = require('mongoose'),
  {
    ReportError
  } = require('./reports-domain');
const policy = require('./reports.policy'),
  readAccess = require('./readaccess');
const {
  withReadContext
} = require('./alignment.repository');
const Goal = require('../models/goal');
const fields = {
  title: 1,
  organizationId: 1,
  planId: 1,
  level: 1,
  status: 1,
  ownerEmployeeId: 1,
  owner: 1,
  departmentId: 1,
  teamId: 1,
  creationMode: 1,
  createdByEmployeeId: 1,
  version: 1,
  approval: 1,
  aggregationMode: 1,
  aggregationConfig: 1,
  checkInRevision: 1,
  reportedProgress: 1,
  verifiedProgress: 1,
  verificationStatus: 1,
  verificationIncomplete: 1
};
function createTrustedAdapters() {
  return {
    Goal,
    withReadContext,
    async loadReportContext(auth, session) {
      const c = await require('./my-goals.repository').createTrustedAdapters().loadPersonalContext(auth, session);
      policy.assert(policy.trusted(c), 403, 'FORBIDDEN');
      const snapshot = await require('./create-objective.repository').createContextLoader()(auth, {}, session);
      return {
        ...c,
        snapshot,
        canExport: policy.canExport(c)
      };
    },
    async authorizedReportFilter(auth, c, session) {
      policy.assert(policy.trusted(c), 403, 'FORBIDDEN');
      const scope = readAccess.planReadFilter(c.actor);
      policy.assert(scope && policy.same(scope.organizationId, c.organizationId), 403, 'FORBIDDEN');
      return {
        ...scope,
        ...readAccess.goalVisibility(c.actor)
      };
    },
    async mapAuthorizedRows(docs, auth, c, session) {
      const projected = await require('./measurement-context').loadSummaries(docs, session);
      const units = policy.unitChoices(c, c.snapshot),
        goalPolicy = require('./create-objective.policy');
      const view = goalPolicy.view(c.snapshot);
      const results = [];
      for (const raw of docs) {
        policy.assert([raw._id, raw.organizationId, raw.planId, raw.ownerEmployeeId].every(mongoose.isObjectIdOrHexString) && policy.same(raw.organizationId, c.organizationId) && c.plans.some(p => policy.same(p.id, raw.planId)), 500, 'INVALID_DATA');
        let proof = projected.get(String(raw._id));
        // A newly supported draft starts at zero. Verify absence of measurements;
        // do not infer a legacy draft's progress or its organizational membership.
        if (!proof && raw.status === 'draft' && require('./key-result.validation').supportedGoal(raw) && raw.checkInRevision === 0 && raw.reportedProgress === 0 && raw.verifiedProgress === null && raw.verificationIncomplete === true && !(await require('../models/goalcheckin').exists({
          goalId: raw._id
        }).session(session))) {
          proof = {
            reportedProgress: 0,
            verifiedProgress: null,
            verificationIncomplete: true
          };
        }
        const navigation = goalPolicy.visible(view, raw);
        results.push({
          id: String(raw._id),
          organizationId: String(raw.organizationId),
          planId: String(raw.planId),
          title: raw.title,
          scope: raw.level,
          status: raw.status,
          ownerName: raw.owner ? [raw.owner.firstName, raw.owner.lastName].filter(x => typeof x === 'string').join(' ').trim() || null : null,
          department: raw.departmentId ? units.departments.get(String(raw.departmentId)) || null : null,
          team: raw.teamId ? units.teams.get(String(raw.teamId)) || null : null,
          ...policy.storedProjection(raw, proof),
          canViewDetails: navigation,
          canViewHistory: navigation
        });
      }
      return results;
    }
  };
}
function createReportsRepository(adapters = createTrustedAdapters()) {
  const {
    Goal: Model,
    loadReportContext,
    authorizedReportFilter,
    mapAuthorizedRows,
    withReadContext: read
  } = adapters;
  if (typeof Model?.aggregate !== 'function' || [loadReportContext, authorizedReportFilter, mapAuthorizedRows, read].some(f => typeof f !== 'function')) throw TypeError('Trusted report models and read/policy adapters required');
  return {
    loadAuthorizedContext(auth, {
      exporting = false
    } = {}) {
      return read(async session => {
        policy.assert(session?.inTransaction?.() === true, 503, 'READ_CONTEXT_UNAVAILABLE', 'Consistent report snapshot unavailable.');
        const asOf = new Date().toISOString(),
          c = await loadReportContext(auth, session);
        policy.assert(c?.allowed === true && mongoose.isObjectIdOrHexString(c.organizationId) && Array.isArray(c.plans), 403, 'FORBIDDEN');
        if (exporting) policy.assert(c.canExport === true, 403, 'FORBIDDEN', 'Export unavailable.');
        const filter = await authorizedReportFilter(auth, c, session);
        policy.assert(filter && typeof filter === 'object' && !Array.isArray(filter) && Object.keys(filter).length > 0, 403, 'FORBIDDEN');
        const ids = c.plans.map(p => {
          policy.assert(mongoose.isObjectIdOrHexString(p.id) && policy.same(p.organizationId, c.organizationId), 500, 'INVALID_DATA');
          return new mongoose.Types.ObjectId(p.id);
        });
        const stages = readAccess.authorizedGoalStages(c.actor, {
          $in: ids
        });
        const docs = await Model.aggregate([...stages, {
          $match: filter
        }, {
          $sort: {
            _id: 1
          }
        }, {
          $limit: 2001
        }, {
          $project: fields
        }]).session(session).exec();
        policy.assert(docs.length <= 2000, 409, 'INCOMPLETE', 'Complete authorized report exceeds the 2000-Goal limit.');
        const goals = await mapAuthorizedRows(docs, auth, c, session);
        policy.assert(Array.isArray(goals) && goals.length === docs.length && new Set(goals.map(g => g.id)).size === docs.length && docs.every(d => goals.some(g => g.id === String(d._id))), 500, 'INVALID_DATA');
        return {
          allowed: true,
          organizationId: c.organizationId,
          plans: c.plans,
          canExport: c.canExport === true,
          asOf,
          goals,
          complete: true
        };
      });
    }
  };
}
module.exports = {
  createReportsRepository,
  createTrustedAdapters
};
