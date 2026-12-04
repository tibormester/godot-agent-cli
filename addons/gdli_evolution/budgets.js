const path = require('node:path');
const {writeJSON, readJSON} = require('./runtime-state');

const defaults = Object.freeze({maxJobsPerDay:24, maxRuntimeMsPerDay:60 * 60_000,
  evaluatorTimeoutMs:10 * 60_000, maxOperationalFailures:3});

function limits(root, override) {
  const input = override || readJSON(path.join(root, '.gdli/evolution/config.json'), {}).limits || {};
  const value = {...defaults, ...input};
  for (const [key, limit] of Object.entries(value)) {
    if (!Object.hasOwn(defaults,key) || !Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid Evolution limit: ' + key);
  }
  if (value.evaluatorTimeoutMs > 20 * 60_000) throw new Error('Evolution evaluatorTimeoutMs cannot exceed twenty minutes');
  return value;
}

function usage(root) {
  const day = new Date().toISOString().slice(0,10);
  const value = readJSON(path.join(root, '.gdli/evolution/usage.json'));
  if (!value || value.day !== day) return {day,jobs:0,runtimeMs:0};
  if (!Number.isSafeInteger(value.jobs) || value.jobs < 0 || !Number.isFinite(value.runtimeMs) || value.runtimeMs < 0) {
    throw new Error('Invalid Evolution usage receipt.');
  }
  return value;
}

// Called inside the control fence; reserve the full timeout so a crashed worker
// cannot erase spending. Successful/failed completion refunds unused runtime.
function reserve(root, config = limits(root)) {
  const value = usage(root);
  const available = config.maxRuntimeMsPerDay - value.runtimeMs;
  if (value.jobs >= config.maxJobsPerDay || available < 1) {
    const retryAt = new Date(Date.parse(value.day + 'T00:00:00Z') + 86400000).toISOString();
    throw Object.assign(new Error('Evolution daily evaluator budget reached. Next allowance: ' + retryAt), {code:'EVOLUTION_BUDGET', retryAt});
  }
  const timeoutMs = Math.min(config.evaluatorTimeoutMs, available);
  writeJSON(path.join(root, '.gdli/evolution/usage.json'), {...value,jobs:value.jobs + 1,runtimeMs:value.runtimeMs + timeoutMs});
  return {day:value.day, reservedMs:timeoutMs, started:Date.now(), timeoutMs};
}

function complete(root, receipt) {
  const value = usage(root);
  if (value.day !== receipt.day) return;
  const actual = Math.min(receipt.reservedMs, Math.max(0, Date.now() - receipt.started));
  writeJSON(path.join(root, '.gdli/evolution/usage.json'), {...value,
    runtimeMs:Math.max(0, value.runtimeMs - receipt.reservedMs + actual)});
}

module.exports = {defaults, limits, usage, reserve, complete};
