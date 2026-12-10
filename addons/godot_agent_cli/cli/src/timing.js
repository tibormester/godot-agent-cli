const fs = require('fs');
const path = require('path');
const { projectRoot } = require('./client');
const { targetMode } = require('./router');
const { sessionDir } = require('./sessions');

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_WARNING_MS = 0;
const IDLE_FRAME_ALLOWANCE_MS = 34;
const PHYSICS_FRAME_ALLOWANCE_MS = 17;
const DEFAULT_CONDITION_SECONDS = 5;
const MAX_CONDITION_SECONDS = 60;

function parseDurationMs(value, label) {
  if (value == null || value === '') {
    const e = new Error(`${label} expects a duration like 500ms, 5s, or 2m`);
    e.client = true;
    throw e;
  }
  const raw = String(value).trim().toLowerCase();
  const m = raw.match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/);
  if (!m) {
    const e = new Error(`${label} expects a duration like 500ms, 5s, or 2m`);
    e.client = true;
    throw e;
  }
  const n = Number(m[1]);
  const unit = m[2] || 's';
  const ms = unit === 'm' ? n * 60000 : unit === 's' ? n * 1000 : n;
  if (!Number.isFinite(ms) || ms < 0) {
    const e = new Error(`${label} must be a non-negative duration`);
    e.client = true;
    throw e;
  }
  return Math.round(ms);
}

function readTiming(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

function saveSessionTiming(cwd, mode, timing, session) {
  const file = path.join(sessionDir(projectRoot(cwd), session), `${mode}.timing.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The launcher holds the mode lock. An editor launch can write its own settings concurrently.
  fs.writeFileSync(file + '.tmp', JSON.stringify(timing, null, 2) + '\n');
  fs.renameSync(file + '.tmp', file);
}

function resolveTiming(opts, target) {
  const mode = targetMode(opts, target);
  const dir = sessionDir(projectRoot(opts.cwd), opts.session);
  const defaults = mode && (readTiming(path.join(dir, `${mode}.timing.json`)) ||
    readTiming(path.join(dir, 'timing.json'))?.[mode]) || {};
  return {
    timeoutMs: opts.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    warningMs: opts.warningMs ?? defaults.warningMs ?? DEFAULT_WARNING_MS,
  };
}

function numberAfter(tokens, flag, coerce) {
  let value = null;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== flag) continue;
    if (i + 1 >= tokens.length) continue;
    const parsed = coerce(String(tokens[i + 1]));
    if (Number.isFinite(parsed) && parsed >= 0) value = parsed;
  }
  return value;
}

function settleAllowanceMs(tokens = []) {
  if (!Array.isArray(tokens)) return 0;
  const conditionSeconds = tokens[0] === 'wait'
    ? Math.min(numberAfter(tokens, '--within', Number) ?? DEFAULT_CONDITION_SECONDS, MAX_CONDITION_SECONDS)
    : 0;
  const conditionMs = Math.round(conditionSeconds * 1000);
  const seconds = numberAfter(tokens, '--time', Number);
  if (seconds != null) return conditionMs + Math.round(seconds * 1000);
  const physicsFrames = numberAfter(tokens, '--physics', (v) => parseInt(v, 10));
  if (physicsFrames != null) return conditionMs + physicsFrames * PHYSICS_FRAME_ALLOWANCE_MS;
  const idleFrames = numberAfter(tokens, '--ticks', (v) => parseInt(v, 10));
  return conditionMs + (idleFrames ?? 0) * IDLE_FRAME_ALLOWANCE_MS;
}

function withAllowance(base, allowanceMs) {
  return {
    timeoutMs: base.timeoutMs + allowanceMs,
    warningMs: base.warningMs > 0 ? base.warningMs + allowanceMs : 0,
    baseTimeoutMs: base.timeoutMs,
    baseWarningMs: base.warningMs,
    settleAllowanceMs: allowanceMs,
  };
}

function warningHandler(opts) {
  return (elapsedMs, info = {}) => {
    if (!opts.json) {
      const allowance = Number(info.settleAllowanceMs || 0);
      const suffix = allowance > 0 ? ` (includes ${allowance}ms requested wait allowance)` : '';
      process.stderr.write(`warning: command still running after ${Math.round(elapsedMs)}ms${suffix}\n`);
    }
  };
}

function sendOptions(opts, target, tokens = []) {
  const base = resolveTiming(opts, target);
  const timing = withAllowance(base, settleAllowanceMs(tokens));
  return {
    ...timing,
    onWarning: warningHandler(opts),
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WARNING_MS,
  IDLE_FRAME_ALLOWANCE_MS,
  PHYSICS_FRAME_ALLOWANCE_MS,
  parseDurationMs,
  resolveTiming,
  saveSessionTiming,
  sendOptions,
  settleAllowanceMs,
};
