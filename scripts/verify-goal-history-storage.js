'use strict';

const mongoose = require('mongoose'),
  storage = require('../src/modules/goals/models/goal-history-event');
async function verify() {
  await storage.storageReady();
  return {
    ready: true,
    collection: storage.HistoryEvent.collection.name,
    appendOnlyPrivileges: true
  };
}
if (require.main === module) (async () => {
  if (!process.env.MONGODB_URI) throw Error('Application MONGODB_URI required');
  await mongoose.connect(process.env.MONGODB_URI, {
    autoIndex: false,
    autoCreate: false
  });
  try {
    console.log(JSON.stringify(await verify()));
  } finally {
    await mongoose.disconnect();
  }
})().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
module.exports = {
  verify
};
