const { fail } = require('./validation');

const LIMITS = Object.freeze({ title: 120, description: 2000, graceDays: 365 });

function isDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateCreate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Expected a JSON object');
  const allowed = ['title', 'description', 'startDate', 'endDate', 'approvalRequired', 'graceDays'];
  if (Object.keys(body).some((key) => !allowed.includes(key))) fail('Unexpected field in create request');
  const { title, description = '', startDate, endDate, approvalRequired = true, graceDays = 0 } = body;
  if (typeof title !== 'string' || !title.trim() || title.trim().length > LIMITS.title) {
    fail('Plan name must contain 1-120 characters');
  }
  if (typeof description !== 'string' || description.trim().length > LIMITS.description) {
    fail('Description must contain at most 2000 characters');
  }
  if (!isDateOnly(startDate) || !isDateOnly(endDate) || endDate < startDate) {
    fail('Provide valid dates with end date on or after start date');
  }
  if (approvalRequired !== true) fail('Independent approval is required for this stage');
  if (!Number.isSafeInteger(graceDays) || graceDays < 0 || graceDays > LIMITS.graceDays) {
    fail('Grace period must be a whole number from 0 to 365');
  }
  return { title: title.trim(), description: description.trim(), startDate, endDate, approvalRequired: true, graceDays };
}

module.exports = { LIMITS, isDateOnly, validateCreate };
