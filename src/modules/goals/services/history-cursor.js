'use strict';

const crypto = require('crypto');
const {
  assert
} = require('./history-domain');
function key() {
  const s = process.env.GOAL_HISTORY_CURSOR_KEY;
  assert(typeof s === 'string' && /^[a-fA-F0-9]{64}$/.test(s), 503, 'HISTORY_KEY_UNAVAILABLE', 'History cursor key unavailable');
  return Buffer.from(s, 'hex');
}
function seal(value) {
  const iv = crypto.randomBytes(12),
    c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  return Buffer.concat([iv, c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
}
function open(token) {
  try {
    assert(/^[A-Za-z0-9_-]+$/.test(token), 400, 'INVALID_CURSOR', 'Invalid cursor');
    const b = Buffer.from(token, 'base64url');
    assert(b.length > 28, 400, 'INVALID_CURSOR', 'Invalid cursor');
    const c = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
    c.setAuthTag(b.subarray(-16));
    return JSON.parse(Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString('utf8'));
  } catch (e) {
    if (e.code === 'HISTORY_KEY_UNAVAILABLE') throw e;
    assert(false, 400, 'INVALID_CURSOR', 'Invalid or expired cursor');
  }
}
function opaqueId(goalId, id) {
  return crypto.createHmac('sha256', key()).update('history-event:' + goalId + ':' + id).digest('base64url');
}
function fingerprint(facts) {
  return crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}
module.exports = {
  seal,
  open,
  opaqueId,
  fingerprint
};
