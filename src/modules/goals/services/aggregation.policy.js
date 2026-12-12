'use strict';

const {
  assert
} = require('./check-in.validation');
function authorize(c, query) {
  assert(c?.visible === true && c.goal, 404, 'UNAVAILABLE', 'Goal unavailable');
  assert(c.canConfigure === true, 403, 'FORBIDDEN', 'Configuration is not authorized');
  assert(c.storageReady === true, 503, 'AGGREGATION_STORAGE_UNAVAILABLE', 'Aggregation audit storage requires initialization');
  const g = c.goal,
    b = query.input;
  assert(g.status === 'draft' && ['draft', 'active'].includes(c.plan.status) && ['not_submitted', 'changes_requested', 'rejected'].includes(g.approval) && g.currentSubmissionId === null && g.approvedSubmissionId === null && g.approvedVersion === null && c.historyComplete && c.noCheckIns && c.childrenComplete && c.definitionValid, 409, 'LOCKED', 'Only eligible unsubmitted drafts may change');
  assert(g.version === b.expectedVersion && g.approvalRevision === b.expectedApprovalRevision && g.checkInRevision === b.expectedCheckInRevision, 409, 'STALE_VERSION', 'Reload configuration');
  return {
    dependencies: c.dependencies
  };
}
module.exports = {
  authorize
};
