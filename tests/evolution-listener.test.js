const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');
const listener = require('../addons/gdli_evolution/listener');
const controls = require('../addons/gdli_evolution/controls');
const {writeJSON} = require('../addons/gdli_evolution/runtime-state');
const {isRunning} = require('../addons/godot_agent_cli/cli/src/processes');
const repo = path.resolve(__dirname, '..');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-listener-'));
  fs.mkdirSync(path.join(root, 'addons'));
  for (const addon of ['godot_agent_cli','gdli_evolution']) {
    fs.symlinkSync(path.join(repo, 'addons', addon), path.join(root, 'addons', addon), process.platform === 'win32' ? 'junction' : 'dir');
  }
  fs.writeFileSync(path.join(root, 'project.godot'), '[editor_plugins]\nenabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")\n');
  t.after(async () => {
    await listener.stop(root);
    fs.rmSync(root, {recursive:true, force:true, maxRetries:5});
  });
  return root;
}
async function until(condition) {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Listener did not reach the expected state.');
    await delay(20);
  }
}
function cli(root, action) {
  const result = spawnSync(process.execPath, [path.join(repo, 'addons/gdli_evolution/cli.js'), action, '--project', root], {encoding:'utf8', timeout:15000});
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a detached listener survives its CLI, elects one owner and preserves explicit stop across automatic starts', async t => {
  const root = fixture(t);
  const first = cli(root, 'start');
  assert.equal(first.running, true);
  assert.notEqual(first.pid, process.pid);
  const repeated = await Promise.all([listener.start(root), listener.start(root)]);
  assert.ok(repeated.every(state => state.pid === first.pid));
  assert.equal(cli(root, 'status').cadence.listener.pid, first.pid);
  // A stale or unrelated request cannot close this owner.
  writeJSON(path.join(root,'.gdli/evolution/listener-stop.json'), {token:'stale-owner'});
  await delay(80);
  assert.equal(listener.status(root).pid, first.pid);
  const stopped = cli(root, 'stop');
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.listener.running, false);
  assert.equal((await listener.start(root, {automatic:true})).paused, true);
  assert.equal(listener.status(root).running, false);
  const resumed = cli(root, 'resume');
  assert.equal(resumed.paused, false);
  assert.equal(resumed.listener.running, true);
});

test('simultaneous independent bootstraps elect one detached listener', async t => {
  const root = fixture(t);
  const starts = await Promise.all([listener.start(root), listener.start(root), listener.start(root)]);
  assert.ok(starts.every(state => state.running));
  assert.equal(new Set(starts.map(state => state.pid)).size, 1);
});

test('ordinary trace capture starts the listener without Godot and pause suppresses restart', async t => {
  const root = fixture(t), store = require('../addons/godot_agent_cli/cli/src/trace-store');
  store.finish(store.start(root, 'inspect', ['inspect']), 0);
  await until(() => listener.status(root).running);
  await listener.stop(root);
  store.finish(store.start(root, 'inspect', ['inspect']), 0);
  await delay(80);
  assert.equal(listener.status(root).running, false);
});

test('disabling Evolution closes its listener and cancels an active evaluator tree', async t => {
  const root = fixture(t), dir = path.join(root,'.gdli/evolution');
  fs.mkdirSync(dir, {recursive:true});
  const marker = path.join(dir,'pids.json'), runner = path.join(dir,'runner.cjs');
  fs.writeFileSync(runner, `const fs=require('node:fs'),{spawn}=require('node:child_process');
    process.stdin.resume();
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    fs.writeFileSync(process.argv[2],JSON.stringify([process.pid,child.pid]));
    setInterval(()=>{},1000);`);
  writeJSON(path.join(dir,'config.json'), {minBursts:1,minThreads:1,runner:{command:process.execPath,args:[runner,marker]}});
  const at = new Date(Date.now()-3600_000-1000).toISOString(), id = require('node:crypto').randomUUID();
  writeJSON(path.join(root,'.gdli/traces/events',at.slice(0,10),'development',at.slice(11,13),id+'.json'),
    {id,at,source:'development',verb:'inspect',target:'game',outcome:'error',durationMs:1});
  await listener.start(root);
  await until(() => fs.existsSync(marker));
  const pids = JSON.parse(fs.readFileSync(marker));
  fs.writeFileSync(path.join(root,'project.godot'), '[editor_plugins]\nenabled=PackedStringArray()\n');
  await until(() => !listener.status(root).running);
  assert.ok(pids.every(pid => !isRunning(pid)));
  assert.deepEqual(controls.running(root), []);
  assert.equal(controls.snapshot(root).paused, false);
  assert.match((await listener.start(root)).reason, /disabled/);
});
