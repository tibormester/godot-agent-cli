// One detached, machine-local scheduler per project. Ownership never authorizes
// signalling a PID read from disk; shutdown uses the listener's private token.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {withModeLock, isRunning} = require('../godot_agent_cli/cli/src/processes');
const {evolutionEnabled} = require('../godot_agent_cli/cli/src/trace-revision');
const {readJSON, writeJSON} = require('./runtime-state');
const controls = require('./controls');

const file = (root, name) => path.join(controls.folder(root), name);
function status(root) {
  const owner = readJSON(file(root, 'listener.json'));
  const running = Number.isSafeInteger(owner?.pid) && owner.pid > 1 && isRunning(owner.pid);
  return {running, ...(running && {pid:owner.pid, startedAt:owner.startedAt}), paused:controls.snapshot(root).paused};
}

async function start(root, {automatic = false} = {}) {
  root = fs.realpathSync(root);
  if (!evolutionEnabled(root)) return {...status(root), reason:'Evolution is disabled in project.godot.'};
  if (controls.snapshot(root).paused) {
    if (automatic) return status(root);
    await controls.resume(root);
  }
  if (status(root).running) return status(root);
  fs.mkdirSync(controls.folder(root), {recursive:true});
  const log = fs.openSync(file(root, 'listener.log'), 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [__filename, 'run', root], {
      cwd:root, detached:true, windowsHide:true, stdio:['ignore', log, log, 'ipc'],
    });
  } finally { fs.closeSync(log); }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Evolution listener did not acknowledge startup. See .gdli/evolution/listener.log.')), 10000);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      error ? reject(error) : resolve(status(root));
    }
    child.once('error', finish);
    child.once('message', message => finish(message.error ? new Error(message.error) : undefined));
    child.once('exit', code => { if (!settled) finish(new Error('Evolution listener exited before startup: ' + code)); });
  });
}

async function stop(root, {timeoutMs = 10000} = {}) {
  // Preserve the delivery fence and evaluator-tree cancellation used by stop.
  // Pausing first also prevents ordinary commands from bootstrapping a replacement.
  const control = await controls.stop(root, {timeoutMs});
  const owner = readJSON(file(root, 'listener.json'));
  if (owner && status(root).running) writeJSON(file(root, 'listener-stop.json'), {token:owner.token});
  const deadline = Date.now() + timeoutMs;
  while (readJSON(file(root, 'listener.json'))?.token === owner?.token && status(root).running) {
    if (Date.now() >= deadline) throw new Error('Evolution work is paused; the listener has not acknowledged shutdown. See .gdli/evolution/listener.log.');
    await delay(30);
  }
  return {...control, listener:status(root)};
}

async function run(root) {
  let subscription, watcher, projectWatcher, owner, closing;
  const cleanup = () => {
    if (owner && readJSON(file(root, 'listener.json'))?.token === owner.token) {
      fs.rmSync(file(root, 'listener.json'), {force:true});
      fs.rmSync(file(root, 'listener-stop.json'), {force:true});
    }
  };
  const close = () => closing ||= (async () => {
    watcher?.close();
    projectWatcher?.close();
    await subscription?.close();
    cleanup();
    // Windows pins this process's cwd (spawned with cwd:root) until it exits;
    // stepping out releases the project directory immediately instead of
    // leaving a caller's post-stop cleanup racing this process's teardown.
    try { process.chdir(os.tmpdir()); } catch {}
  })().catch(error => { console.error(error); process.exitCode = 1; cleanup(); });
  try {
    const acquired = await withModeLock(root, 'listener', 'evolution', async () => {
      if (status(root).running || status(root).paused || !evolutionEnabled(root)) return false;
      owner = {pid:process.pid, token:randomUUID(), startedAt:new Date().toISOString()};
      writeJSON(file(root, 'listener.json'), owner);
      process.once('exit', cleanup);
      const checkStop = () => {
        if (readJSON(file(root, 'listener-stop.json'))?.token === owner.token ||
            controls.snapshot(root).paused || !evolutionEnabled(root)) close();
      };
      watcher = fs.watch(controls.folder(root), (event, name) => {
        if (!name || ['listener-stop.json','control.json'].includes(name)) checkStop();
      });
      projectWatcher = fs.watch(root, (event, name) => { if (!name || name === 'project.godot') checkStop(); });
      for (const activeWatcher of [watcher, projectWatcher]) activeWatcher.on('error', error => {
        console.error(error); process.exitCode = 1; close();
      });
      subscription = require('./scheduler').subscribe(root, {notice:message => { if (message) console.error(message); }});
      process.once('SIGTERM', close);
      process.once('SIGINT', close);
      checkStop();
      return true;
    });
    process.send?.({ready:true, acquired});
    if (process.connected) process.disconnect();
  } catch (error) { await close(); throw error; }
}

if (require.main === module) {
  const [action, root] = process.argv.slice(2);
  Promise.resolve().then(() => action === 'run' ? run(root) : action === 'start' ? start(root, {automatic:true}) : Promise.reject(new Error('Use start or run.')))
    .then(result => { if (result) console.log(JSON.stringify(result)); }, error => {
      console.error(error);
      process.send?.({error:error.message});
      if (process.connected) process.disconnect();
      process.exitCode = 1;
    });
}
module.exports = {start, stop, status};
