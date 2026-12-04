const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {withModeLock, isRunning} = require('../godot_agent_cli/cli/src/processes');
const {writeJSON, readJSON} = require('./runtime-state');

const folder = root => path.join(root, '.gdli', 'evolution');
const locked = (root, fn) => withModeLock(root, 'control', 'evolution', fn);

function snapshot(root) {
  const value = readJSON(path.join(folder(root), 'control.json'), {generation:0, paused:false});
  if (!value || !Number.isSafeInteger(value.generation) || value.generation < 0 || typeof value.paused !== 'boolean') {
    throw new Error('Invalid Evolution control state. Repair control.json before continuing.');
  }
  return value;
}

function assertActive(root, generation) {
  const current = snapshot(root);
  if (current.paused || current.generation !== generation) {
    throw Object.assign(new Error('Evolution work was cancelled. Resume and request a fresh check.'), {code:'EVOLUTION_CANCELLED'});
  }
}

// Delivery and revocation share only this short fence, never the evaluator lock.
async function withDeliveryFence(root, generation, fn) {
  return locked(root, () => { assertActive(root, generation); return fn(); });
}

function running(root) {
  const dir = path.join(folder(root), 'running');
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).flatMap(name => {
    const file = path.join(dir, name), record = readJSON(file);
    if (!record) return [];
    if (!Number.isSafeInteger(record.owner) || record.owner <= 1 ||
        !Number.isSafeInteger(record.pid) || record.pid <= 1) throw new Error('Invalid Evolution execution receipt.');
    if (!isRunning(record.owner) && !isRunning(record.pid)) { fs.rmSync(file, {force:true}); return []; }
    return [{...record, file}];
  });
}

async function stop(root, {pause = true, timeoutMs = 10000} = {}) {
  const next = await locked(root, () => {
    const current = snapshot(root);
    if (current.generation >= Number.MAX_SAFE_INTEGER) throw new Error('Evolution cancellation generation exhausted');
    const value = {generation:current.generation + 1, paused:pause || current.paused, at:new Date().toISOString()};
    writeJSON(path.join(folder(root), 'control.json'), value);
    return value;
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const active = running(root).filter(item => item.generation < next.generation);
    if (!active.length) return {...next, stopped:true};
    if (active.some(item => !isRunning(item.owner) && isRunning(item.pid))) {
      throw new Error('Evolution delivery is paused, but an orphaned evaluator needs inspection before shutdown can be acknowledged.');
    }
    if (Date.now() >= deadline) throw new Error('Evolution delivery is paused; cancellation is still waiting for a running evaluator.');
    await delay(30);
  }
}

async function resume(root) {
  return locked(root, () => {
    const current = snapshot(root);
    if (current.generation >= Number.MAX_SAFE_INTEGER) throw new Error('Evolution cancellation generation exhausted');
    const value = {generation:current.generation + 1, paused:false, at:new Date().toISOString()};
    writeJSON(path.join(folder(root), 'control.json'), value);
    return value;
  });
}

module.exports = {folder, snapshot, assertActive, withDeliveryFence, stop, resume, running};
