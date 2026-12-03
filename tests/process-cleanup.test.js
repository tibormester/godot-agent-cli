const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { killTracked } = require('../addons/godot_agent_cli/cli/src/processes');

const exec = promisify(execFile);
const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');
const src = path.resolve(path.dirname(cli), '../src');

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-cleanup-'));
  fs.mkdirSync(path.join(dir, '.gdli'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, '.gdli/game.pid') };
}

async function childProcess(t, detached = false) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached, stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return child.pid;
}

async function runCli(dir, args, preload) {
  const flags = [];
  if (preload) {
    const file = path.join(dir, 'preload.cjs');
    fs.writeFileSync(file, preload);
    flags.push('--require', file);
  }
  try {
    const { stdout } = await exec(process.execPath, [...flags, cli, ...args, '--json'], { cwd: dir });
    return { status: 0, result: JSON.parse(stdout) };
  } catch (error) {
    if (!error.stdout) throw error;
    return { status: error.code, result: JSON.parse(error.stdout) };
  }
}

test('launch reports an error and clears tracking if the process exits before readiness', async (t) => {
  const { dir, file } = project(t);
  // Node exits immediately when given Godot's --headless flag.
  const { status, result } = await runCli(dir, ['launch', '--headless', '--godot', process.execPath]);
  assert.equal(status, 1);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'launch_failed');
  assert.equal(fs.existsSync(file), false);
});

// Inject an OS failure only for the disposable target. Leave liveness checks intact.
function denyTermination(pid) {
  return `
    const cp = require('node:child_process');
    const original = cp.execFileSync;
    cp.execFileSync = (command, ...args) => {
      if (command === 'taskkill') throw new Error('taskkill unavailable');
      return original(command, ...args);
    };
    const kill = process.kill.bind(process);
    process.kill = (target, signal) => {
      if (Math.abs(target) === ${pid} && signal !== 0) throw new Error('termination denied');
      return kill(target, signal);
    };`;
}

test('kill stops a tracked child and only retires a stale record after checking it', async (t) => {
  const { dir, file } = project(t);
  const pid = await childProcess(t);
  fs.writeFileSync(file, String(pid));
  assert.deepEqual(await runCli(dir, ['kill', '--game']), { status: 0, result: { ok: true, data: { killed: true } } });
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, String(pid));
  assert.deepEqual(await runCli(dir, ['kill', '--game']), { status: 0, result: { ok: true, data: { killed: false } } });
  assert.equal(fs.existsSync(file), false);
});

test('kill retains malformed and live PID records when cleanup fails', async (t) => {
  const { dir, file } = project(t);
  const pid = await childProcess(t);
  for (const value of ['-1', '1', '0', 'garbage', String(pid)]) {
    fs.writeFileSync(file, value);
    const { status, result } = await runCli(dir, ['kill', '--game'], denyTermination(pid));
    assert.equal(status, 1);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'kill_failed');
    assert.equal(fs.readFileSync(file, 'utf8'), value);
  }
  assert.doesNotThrow(() => process.kill(pid, 0));
});

test('kill also terminates a detached launch’s child process', async (t) => {
  const { dir, file } = project(t);
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 1, 'ignore'] });
    child.once('spawn', () => console.log(child.pid));
  `;
  const parent = spawn(process.execPath, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const [line] = await once(parent.stdout, 'data');
  const grandchild = Number(line.toString().trim());
  t.after(() => {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    try { process.kill(grandchild, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
  fs.writeFileSync(file, String(parent.pid));
  // Both generations hold the same output pipe. EOF confirms both have released it.
  const closed = once(parent.stdout, 'end').then(() => true);
  assert.equal((await runCli(dir, ['kill', '--game'])).status, 0);
  assert.equal(await Promise.race([closed, delay(3000, false, { ref: false })]), true);
});

test('kill recognizes a Linux child awaiting reaping', { skip: process.platform !== 'linux' }, async (t) => {
  const { dir, file } = project(t);
  const pid = await childProcess(t);
  fs.writeFileSync(file, String(pid));
  // A synchronous parent cannot reap its child until the CLI has returned.
  const stdout = execFileSync(process.execPath, [cli, 'kill', '--game', '--json'], { cwd: dir });
  assert.deepEqual(JSON.parse(stdout), { ok: true, data: { killed: true } });
  assert.equal(fs.existsSync(file), false);
});

test('transient teardown stops its own child and preserves a replacement PID', async (t) => {
  const { dir, file } = project(t);
  const original = await childProcess(t, true);
  const replacement = await childProcess(t);
  fs.writeFileSync(file, String(replacement));
  await killTracked(dir, 'game', original);
  assert.throws(() => process.kill(original, 0), { code: 'ESRCH' });
  assert.doesNotThrow(() => process.kill(replacement, 0));
  assert.equal(fs.readFileSync(file, 'utf8'), String(replacement));
});

test('a failed transient teardown returns one CLI error and leaves the live process tracked', async (t) => {
  const { dir, file } = project(t);
  const pid = await childProcess(t);
  fs.writeFileSync(file, String(pid));
  const preload = denyTermination(pid) + `
    require(${JSON.stringify(path.join(src, 'client'))}).probe = async () => false;
    require(${JSON.stringify(path.join(src, 'launch'))}).launch = async () => ({ ok: true, port: 12345, pid: ${pid} });
    require(${JSON.stringify(path.join(src, 'router'))}).fetchRegistry = async () => [];
  `;
  const { status, result } = await runCli(dir, ['verbs', '--headless'], preload);
  assert.equal(status, 1);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /could not clean up game PID/);
  assert.equal(fs.readFileSync(file, 'utf8'), String(pid));
  assert.doesNotThrow(() => process.kill(pid, 0));
});

test('checker timeout stops its child process', async (t) => {
  const { dir } = project(t);
  const checker = path.join(dir, 'addons/godot_agent_cli/tools/check.gd');
  fs.mkdirSync(path.dirname(checker), { recursive: true });
  fs.writeFileSync(checker, '');
  const pidFile = path.join(dir, 'checker-child.pid');
  const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const preload = `
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = (command, args, options) => spawn(process.execPath, ['-e', ${JSON.stringify(script)}], options);
    require(${JSON.stringify(path.join(src, 'router'))}).resolvePort = async () => null;
  `;
  const { status, result } = await runCli(dir, ['check', '--timeout', '700ms'], preload);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => {
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
  assert.equal(status, 1);
  assert.match(result.error.message, /timed out after 700ms/);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
