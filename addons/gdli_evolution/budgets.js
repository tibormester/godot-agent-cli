const path = require('node:path');
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const {writeJSON, readJSON} = require('./runtime-state');
const {withModeLock} = require('../godot_agent_cli/cli/src/processes');

const defaults = Object.freeze({maxJobsPerDay:24, maxRuntimeMsPerDay:60 * 60_000,
  evaluatorTimeoutMs:10 * 60_000, maxOperationalFailures:3});

function limits(root, override) {
  const input = override || readJSON(path.join(root, '.gdli/evolution/config.json'), {}).limits || {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Evolution limits must be an object');
  const value = {...defaults, ...input};
  for (const [key, limit] of Object.entries(value)) {
    if (!Object.hasOwn(defaults,key) || (limit !== null && (!Number.isSafeInteger(limit) || limit < 1))) throw new Error('Invalid Evolution limit: ' + key);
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
  const available = config.maxRuntimeMsPerDay === null ? Infinity : config.maxRuntimeMsPerDay - value.runtimeMs;
  if ((config.maxJobsPerDay !== null && value.jobs >= config.maxJobsPerDay) || available < 1) {
    const retryAt = new Date(Date.parse(value.day + 'T00:00:00Z') + 86400000).toISOString();
    throw Object.assign(new Error('Evolution daily evaluator budget reached. Next allowance: ' + retryAt), {code:'EVOLUTION_BUDGET', retryAt});
  }
  const bounded = Math.min(config.evaluatorTimeoutMs === null ? Infinity : config.evaluatorTimeoutMs, available);
  const timeoutMs = Number.isFinite(bounded) ? bounded : null;
  const reservedMs = timeoutMs ?? 0;
  writeJSON(path.join(root, '.gdli/evolution/usage.json'), {...value,jobs:value.jobs + 1,runtimeMs:value.runtimeMs + reservedMs});
  return {day:value.day, reservedMs, started:Date.now(), timeoutMs};
}

function complete(root, receipt) {
  const value = usage(root);
  if (value.day !== receipt.day) return;
  const elapsed = Math.max(0, Date.now() - receipt.started);
  const actual = receipt.timeoutMs === null ? elapsed : Math.min(receipt.reservedMs, elapsed);
  writeJSON(path.join(root, '.gdli/evolution/usage.json'), {...value,
    runtimeMs:Math.max(0, value.runtimeMs - receipt.reservedMs + actual)});
}

function configuration(root) {
  let raw = '';
  try { raw = fs.readFileSync(path.join(root,'.gdli/evolution/config.json'),'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const config = raw ? JSON.parse(raw) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid Evolution configuration');
  return {config, revision:createHash('sha256').update(raw).digest('hex')};
}

async function saveLimits(root, input) {
  const invalid = message => Object.assign(new Error(message),{statusCode:400});
  if (!input || Object.keys(input).some(key => !['revision','limits'].includes(key)) ||
      !/^[a-f0-9]{64}$/.test(input.revision || '') || !input.limits ||
      Object.keys(input.limits).length !== Object.keys(defaults).length) throw invalid('Supply the current allowance revision and all four limits');
  let next;
  try { next = limits(root,input.limits); } catch (error) { throw invalid(error.message); }
  return withModeLock(root,'control','evolution',() => {
    const current = configuration(root);
    if (current.revision !== input.revision) throw Object.assign(new Error('Evolution settings changed. Reload before saving your allowances.'),{statusCode:409});
    writeJSON(path.join(root,'.gdli/evolution/config.json'),{...current.config,limits:next});
    return {limits:next,revision:configuration(root).revision};
  });
}

module.exports = {defaults, limits, usage, reserve, complete, configuration, saveLimits};
