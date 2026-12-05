const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {withModeLock, isRunning} = require('../godot_agent_cli/cli/src/processes');
const {readReportEvents} = require('../godot_agent_cli/cli/src/trace-store');
const {evolutionEnabled} = require('../godot_agent_cli/cli/src/trace-revision');
const {writeJSON} = require('./evaluator');
const controls = require('./controls');

const HOUR = 60 * 60_000;
const progressing = new Set(['investigate','acceptance','propose','check','land','judge','observe','rebase','superseded','review-required']);

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function newer(a, b) {
  if (!a || !b) return a || b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  if (a.id !== b.id) return a.id > b.id ? a : b;
  return a.phase === 'finish' ? a : b;
}

function handled(state, activity) {
  if (state.active || !state.completed) return false;
  return newer(state.completed, activity) === state.completed ||
    (state.completed.id === activity.id && state.completed.phase === activity.phase);
}

function cadenceStatus(root) {
  const dir = path.join(root, '.gdli', 'evolution');
  const state = read(path.join(dir,'cadence.json')) || {};
  const activity = newer(read(path.join(dir,'activity.json')), newer(state.recovered, newer(state.active, state.completed)));
  const view = {listener:require('./listener').status(root), enabled:evolutionEnabled(root), idleMs:HOUR, lastActivity:activity ? {...activity, at:new Date(activity.at).toISOString()} : null,
    nextCheckAt:null, retryAt:state.retryAt ? new Date(state.retryAt).toISOString() : null};
  if (!view.enabled) return {...view,status:'disabled'};
  if (controls.snapshot(root).paused) return {...view,status:'paused'};
  if (state.owner && isRunning(state.owner)) return {...view, status:'running'};
  if (!activity) return {...view, status:'awaiting-activity'};
  if (handled(state, activity)) return {...view, status:'caught-up'};
  const quietAt = activity.at + HOUR;
  const dueAt = Math.max(quietAt, state.retryAt || 0);
  const status = dueAt <= Date.now() ? 'ready' : state.retryAt > quietAt ? 'backoff' : 'waiting-for-quiet';
  return {...view, status, nextCheckAt:new Date(dueAt).toISOString(), ...(state.reason && {reason:state.reason})};
}

function recoverActivity(root) {
  let latest;
  for (const event of readReportEvents(root, {source:'development', retainCommands:false})) {
    if (event.reviewActivity) continue;
    const completed = event.outcome !== 'unknown';
    latest = newer(latest, {id:event.id, at:Date.parse(event.at) + (completed ? event.durationMs : 0),
      phase:completed ? 'finish' : 'start'});
  }
  return latest;
}

async function runStage(root, context) {
  // Controller changes require explicit approval. Each stage loads one installed revision.
  const script = path.join(root, 'addons', 'gdli_evolution', 'scheduler.js');
  const result = await promisify(execFile)(process.execPath, [script, 'stage', root, String(context.generation)], {cwd:root, windowsHide:true});
  return JSON.parse(result.stdout);
}

function subscribe(root, {idleMs = HOUR, backoffMs = 60_000, tick = runStage, notice = () => {}} = {}) {
  const dir = path.join(root, '.gdli', 'evolution');
  const signal = path.join(dir, 'activity.json'), cursor = path.join(dir, 'cadence.json');
  fs.mkdirSync(dir, {recursive:true});
  let latest, timer, watcher, retryWatch;
  let stopped = false, busy = false, ownsWork = false, closePromise;
  const ownerId = randomUUID();
  const locked = fn => withModeLock(root, 'cadence', 'evolution', fn);

  function readActivity() {
    const mark = read(signal);
    if (mark && typeof mark.id === 'string' && Number.isFinite(mark.at)) latest = newer(latest, mark);
    return latest;
  }
  function due(state, activity) {
    const control = controls.snapshot(root);
    if (control.paused) return;
    if (state.owner && state.ownerId !== ownerId && isRunning(state.owner)) return Date.now() + 30 * 60_000;
    if (!activity) return;
    if (handled(state, activity) && (state.generation === undefined || state.generation === control.generation)) return;
    return Math.max(activity.at + idleMs, state.retryAt || 0);
  }
  function schedule() {
    clearTimeout(timer);
    if (stopped || busy || !evolutionEnabled(root)) return;
    try {
      const state = read(cursor) || {};
      const deadline = due(state, newer(readActivity(), newer(state.active, state.recovered)));
      if (deadline !== undefined) timer = setTimeout(work, Math.min(2147483647, Math.max(1, deadline - Date.now())));
    } catch (error) {
      notice(error.message);
      timer = setTimeout(schedule, backoffMs);
    }
  }
  async function work() {
    if (busy || stopped) return;
    busy = true;
    let retryDelay;
    try {
      // Serialize only the cursor updates. A second editor sleeps while the
      // owner evaluates, and receives a filesystem event when the lease clears.
      const claim = await locked(() => {
        const state = read(cursor) || {};
        const activity = newer(readActivity(), newer(state.active, state.recovered));
        const deadline = due(state, activity);
        if (stopped || !evolutionEnabled(root) || deadline === undefined || deadline > Date.now()) return;
        const generation = controls.snapshot(root).generation;
        writeJSON(cursor, {...state, active:activity, owner:process.pid, ownerId,generation});
        return {activity,generation};
      });
      if (!claim) return;
      const active = claim.activity;
      ownsWork = true;
      let result, failure;
      try { result = await tick(root,{generation:claim.generation}); }
      catch (error) { failure = error; }
      await locked(() => {
        const state = read(cursor) || {};
        if (state.owner !== process.pid || state.ownerId !== ownerId) return;
        delete state.owner;
        delete state.ownerId;
        if (failure || result.job === 'waiting') {
          state.failures = (state.failures || 0) + 1;
          state.reason = failure?.message || result.reason;
          const retry = Date.parse(result?.retryAt);
          // After the first stage error let the worker defer its failing job
          // and advance other runnable findings before sleeping through a retry.
          const delay = failure && state.failures === 1 ? 1000 :
            Math.min(30 * 60_000, backoffMs * 2 ** Math.min(state.failures - 1, 5));
          state.retryAt = Number.isFinite(retry) ? Math.max(Date.now() + 1000, retry) : Date.now() + delay;
        } else {
          delete state.failures;
          delete state.retryAt;
          delete state.reason;
          if (!progressing.has(result.job)) {
            state.completed = active;
            delete state.active;
          }
        }
        writeJSON(cursor, state);
      });
      notice(failure?.message);
    } catch (error) {
      notice(error.message);
      retryDelay = backoffMs;
    } finally {
      busy = false;
      ownsWork = false;
      // Timers may wake before the wall-clock deadline, or activity may move
      // it while we acquire the lock. An unclaimed wake still needs a timer.
      if (retryDelay === undefined) schedule();
      else if (!stopped) timer = setTimeout(schedule, retryDelay);
    }
  }
  async function watch() {
    if (stopped) return;
    try {
      watcher = fs.watch(dir, (event, name) => {
        if (!name || ['activity.json','cadence.json','control.json'].includes(name)) schedule();
      });
      watcher.once('error', error => {
        watcher.close();
        notice(error.message);
        if (!stopped) retryWatch = setTimeout(watch, backoffMs);
      });
      // Install the watcher before reconstructing history so an ordinary call
      // arriving during startup or a watcher reconnect cannot slip between them.
      latest = newer(latest, recoverActivity(root));
      if (latest) await locked(() => {
        const state = read(cursor) || {};
        if (newer(state.recovered,latest) !== state.recovered) writeJSON(cursor, {...state, recovered:latest});
      });
      schedule();
    } catch (error) {
      watcher?.close();
      notice(error.message);
      if (!stopped) retryWatch = setTimeout(watch, backoffMs);
    }
  }
  watch();
  return {close() {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(retryWatch);
    watcher?.close();
    // Only an owner with current work revokes that generation. Closing a second
    // idle editor must not cancel another editor's evaluator.
    closePromise ||= ownsWork ? controls.stop(root,{pause:false}) : Promise.resolve();
    return closePromise;
  }};
}

if (require.main === module) {
  const [action, root, generation] = process.argv.slice(2);
  if (action === 'stage') {
    if (!/^\d+$/.test(generation || '') || !Number.isSafeInteger(Number(generation))) {
      console.error('Evolution stage requires its claimed cancellation generation.');
      process.exitCode = 1;
    } else require('./worker').tick(root,{generation:Number(generation)}).then(({job, retryAt, reason}) => console.log(JSON.stringify({job, retryAt, reason})),
      error => {console.error(error.message); process.exitCode = 1;});
  } else if (action === 'watch') {
    const sub = subscribe(root, {notice:message => {
      if (!process.stdout.writableEnded) process.stdout.write(JSON.stringify({notice:message || ''}) + '\n');
    }});
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      try {
        await sub.close();
        if (!process.stdout.writableEnded) process.stdout.end('stopped\n');
      } catch (error) {
        if (!process.stdout.writableEnded) process.stdout.end(JSON.stringify({notice:error.message}) + '\n');
        process.exitCode = 1;
      }
      process.stdin.destroy();
    };
    process.stdout.on('error', stop);
    process.stdin.on('end', stop);
    process.stdin.on('error', stop);
    process.stdin.on('data', stop);
    process.stdin.resume();
  } else process.exitCode = 1;
}
module.exports = {subscribe, cadenceStatus, HOUR};
