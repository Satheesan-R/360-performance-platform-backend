const mongoose = require('mongoose');
const { authorizeSelection } = require('./create-objective.policy');
const { fail } = require('./validation');

const order = ['Organization', 'GoalPlan', 'User', 'Employee', 'Department', 'Team', 'Goal'];
function createAuthorizedWrite({ models, loadAuthorizedContext, connection = mongoose.connection }) {
  if (!models || typeof loadAuthorizedContext !== 'function' || typeof connection.transaction !== 'function') {
    throw new TypeError('Transactional models and trusted context loader required');
  }
  return async function withAuthorizedWrite(actor, query, work) {
    try {
      return await connection.transaction(async (session) => {
        if (!session) throw new Error('A real transaction session is required');
        const before = authorizeSelection(await loadAuthorizedContext(actor, query, session), query);
        const dependencies = before.dependencies.sort((a, b) => order.indexOf(a.model) - order.indexOf(b.model)
          || String(a.id).localeCompare(String(b.id)));
        // No-op updates do not provide this guarantee. Increment an existing internal
        // version, without changing business fields or their timestamps. Writers in
        // other modules need not cooperate: modifying the same document conflicts.
        for (const dependency of dependencies) {
          const model = models[dependency.model];
          const update = { $inc: { [dependency.model === 'GoalPlan' ? 'writeVersion' : '__v']: 1 } };
          const locked = await model.findOneAndUpdate({ _id: dependency.id }, update,
            { session, new: true, timestamps: false }).select('_id').lean();
          if (!locked) fail('Objective eligibility changed; reload creation options', 409);
        }
        const snapshot = await loadAuthorizedContext(actor, query, session);
        const after = authorizeSelection(snapshot, query);
        const lockedKeys = new Set(dependencies.map((dep) => `${dep.model}:${dep.id}`));
        if (after.dependencies.some((dep) => !lockedKeys.has(`${dep.model}:${dep.id}`))) {
          fail('Objective eligibility changed; reload creation options', 409);
        }
        return work(snapshot, session);
      }, { readPreference: 'primary', readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    } catch (error) {
      if ([20, 303].includes(error.code) || /Transaction numbers are only allowed|does not support retryable writes/i.test(error.message)) {
        fail('Goal creation requires a transaction-capable MongoDB replica set', 503);
      }
      if ([112, 244, 251].includes(error.code) || error.hasErrorLabel?.('TransientTransactionError')) {
        fail('Concurrent Goal changes prevented creation; reload creation options', 409);
      }
      throw error;
    }
  };
}
module.exports = { createAuthorizedWrite };
