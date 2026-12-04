const mongoose = require('mongoose');
const { fail } = require('./validation');

const scopes = Object.freeze(['organization', 'department', 'team', 'individual']);
const modes = ['assign', 'propose'];
const queryFields = ['mode', 'planId', 'scope', 'departmentId', 'teamId', 'ownerId'];
const createFields = [...queryFields, 'title', 'description', 'parentId', 'standaloneReason'];

function clean(raw, fields) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some((key) => !fields.includes(key))) fail('Unexpected Objective fields');
  return raw;
}
function identifier(value, required = false, empty = false) {
  if (value === undefined && !required || empty && value === '') return '';
  if (typeof value !== 'string' || !mongoose.isObjectIdOrHexString(value)) fail('Invalid Objective identifier');
  return value.toLowerCase();
}
function text(value, maximum, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.trim().length > maximum || required && !value.trim()) fail('Invalid Objective text');
  return value.trim();
}
function parseQuery(raw) {
  const q = clean(raw, queryFields);
  if (!modes.includes(q.mode) || q.scope !== undefined && q.scope !== '' && !scopes.includes(q.scope)) fail('Invalid Objective selection');
  return { mode: q.mode, scope: q.scope || '', planId: identifier(q.planId, false, true),
    departmentId: identifier(q.departmentId, false, true), teamId: identifier(q.teamId, false, true),
    ownerId: identifier(q.ownerId, false, true) };
}
function parseCreate(raw) {
  const q = clean(raw, createFields);
  if (!modes.includes(q.mode) || !scopes.includes(q.scope)) fail('Invalid Objective mode or scope');
  if (q.mode === 'propose' && (q.scope !== 'individual' || Object.hasOwn(q, 'ownerId'))) {
    fail('Self-proposals require individual scope and a server-resolved owner');
  }
  if (q.scope !== 'department' && Object.hasOwn(q, 'departmentId')
    || q.scope !== 'team' && Object.hasOwn(q, 'teamId')) fail('Unexpected organizational unit');
  const result = { mode: q.mode, scope: q.scope, planId: identifier(q.planId, true),
    ownerId: q.mode === 'assign' ? identifier(q.ownerId, true) : '',
    departmentId: q.scope === 'department' ? identifier(q.departmentId, true) : '',
    teamId: q.scope === 'team' ? identifier(q.teamId, true) : '',
    title: text(q.title, 160, true), description: text(q.description, 2000),
    parentId: identifier(q.parentId), standaloneReason: text(q.standaloneReason, 1000) };
  if (q.scope === 'organization' && (result.parentId || result.standaloneReason)) fail('Organization Goals must be roots');
  if (q.scope !== 'organization' && Boolean(result.parentId) === Boolean(result.standaloneReason)) {
    fail('Select a parent or provide a standalone reason');
  }
  return result;
}
const forbidden = () => fail('Objective creation or selected alignment is not permitted', 403);
module.exports = { scopes, parseQuery, parseCreate, forbidden };
