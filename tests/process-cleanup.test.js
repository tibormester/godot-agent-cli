const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { killTracked, readOwner, writeOwner, withModeLock, terminateProcess } = require('../addons/godot_agent_cli/cli/src/processes');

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
  return child;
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
  assert.equal(readOwner(dir, 'game', 'default'), null);
});

test('legacy PID files never authorize shutdown, and dead records can be retired', async (t) => {
  const { dir, file } = project(t);
  const child = await childProcess(t);
  for (const value of ['-1', '1', '0', 'garbage', String(child.pid)]) {
    fs.writeFileSync(file, value);
    const { status, result } = await runCli(dir, ['kill', '--game']);
    assert.equal(status, 1);
    assert.equal(result.error.code, 'kill_failed');
    assert.match(result.error.message, /legacy/);
    assert.equal(fs.readFileSync(file, 'utf8'), value);
    assert.doesNotThrow(() => process.kill(child.pid, 0));
  }
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  const { result } = await runCli(dir, ['kill', '--game']);
  assert.deepEqual(result, { ok: true, data: { killed: false } });
  assert.equal(fs.existsSync(file), false);
});

test('malformed ownership records remain available for manual inspection', async (t) => {
  const { dir } = project(t);
  const owner = path.join(dir, '.gdli/game.owner.json');
  for (const value of ['{', JSON.stringify({ launch_id: '../outside', pid: process.pid })]) {
    fs.writeFileSync(owner, value);
    await assert.rejects(killTracked(dir, 'game'), /invalid ownership record/);
    assert.equal(fs.readFileSync(owner, 'utf8'), value);
  }
});

test('a Linux process awaiting reaping counts as exited', { skip: process.platform !== 'linux' }, async (t) => {
  const { dir, file } = project(t);
  const child = await childProcess(t);
  fs.writeFileSync(file, String(child.pid));
  child.kill();
  // The parent stays blocked until the CLI returns and cannot reap the exited child.
  const stdout = execFileSync(process.execPath, [cli, 'kill', '--game', '--json'], { cwd: dir });
  assert.deepEqual(JSON.parse(stdout), { ok: true, data: { killed: false } });
  assert.equal(fs.existsSync(file), false);
});

// The stand-in listener records every request. The process representing the game exits
// only when the test's shutdown handler accepts the verified request.
async function endpoint(t, dir, handler, mode = 'game') {
  const child = await childProcess(t);
  const requests = [];
  const record = { project: dir, session: 'default', mode, pid: child.pid, launch_id: randomUUID() };
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (part) => {
      buffer += part;
      if (!buffer.includes('\n')) return;
      const request = JSON.parse(buffer);
      requests.push(request);
      const data = handler(request, record, child);
      socket.end(JSON.stringify({ id: request.id, ok: true, data }) + '\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  record.port = server.address().port;
  writeOwner(dir, mode, 'default', record);
  return { child, record, requests };
}

test('shutdown uses the launch-specific port and retires ownership after verified exit', async (t) => {
  const { dir } = project(t);
  const { requests, record } = await endpoint(t, dir, (request, identity, child) => {
    if (request.cmd === '__gdli_ready') return identity;
    assert.equal(request.cmd, '__gdli_shutdown');
    for (const key of ['pid', 'mode', 'session', 'launch_id']) assert.equal(request.params[key], identity[key]);
    child.kill();
    return { ...identity, shutdown_requested: true };
  });
  const portFile = path.join(dir, '.gdli', `game-${record.launch_id}.port`);
  fs.writeFileSync(portFile, String(record.port));
  writeOwner(dir, 'game', 'default', { ...record, port: null });
  const stopped = await runCli(dir, ['kill', '--game']);
  assert.deepEqual(stopped, { status: 0, result: { ok: true, data: { killed: true } } });
  assert.deepEqual(requests.map((r) => r.cmd), ['__gdli_ready', '__gdli_shutdown']);
  assert.equal(readOwner(dir, 'game', 'default'), null);
  assert.equal(fs.existsSync(portFile), false);
});

test('mismatched or missing readiness never sends a shutdown request', async (t) => {
  const { dir } = project(t);
  const { record, requests, child } = await endpoint(t, dir, (_, identity) => ({ ...identity, session: 'different' }));
  await assert.rejects(killTracked(dir, 'game'), /no published listener confirmed/);
  assert.deepEqual(requests.map((r) => r.cmd), ['__gdli_ready']);
  writeOwner(dir, 'game', 'default', { ...record, port: null });
  await assert.rejects(killTracked(dir, 'game'), /no published listener confirmed/);
  assert.equal(readOwner(dir, 'game', 'default').launch_id, record.launch_id);
  assert.doesNotThrow(() => process.kill(child.pid, 0));
});

test('an editor that changed ports is stopped only at the verified replacement port', async (t) => {
  const { dir } = project(t);
  const staleRequests = [];
  const stale = net.createServer((socket) => socket.once('data', (line) => {
    const request = JSON.parse(line);
    staleRequests.push(request.cmd);
    socket.end(JSON.stringify({ id: request.id, ok: false }) + '\n');
  }));
  stale.listen(0, '127.0.0.1');
  await once(stale, 'listening');
  t.after(() => stale.close());
  const { record } = await endpoint(t, dir, (request, identity, child) => {
    const returned = { ...identity, project: dir + '/.' };
    if (request.cmd === '__gdli_ready') return returned;
    assert.deepEqual(request.params, returned);
    child.kill();
    return { ...returned, shutdown_requested: true };
  }, 'editor');
  writeOwner(dir, 'editor', 'default', { ...record, port: stale.address().port });
  fs.writeFileSync(path.join(dir, '.gdli/editor.port'), String(record.port));
  assert.deepEqual(await killTracked(dir, 'editor'), { mode: 'editor', pid: record.pid, killed: true });
  assert.deepEqual(staleRequests, ['__gdli_ready']);
});

test('transient cleanup leaves a replacement launch alone, including when its PID matches', async (t) => {
  const { dir } = project(t);
  const { record, requests } = await endpoint(t, dir, (_, identity) => identity);
  assert.equal(await killTracked(dir, 'game', record.pid, 'default', randomUUID()), null);
  assert.equal(await killTracked(dir, 'game', record.pid + 1, 'default', record.launch_id), null);
  assert.deepEqual(requests, []);
  assert.deepEqual(readOwner(dir, 'game', 'default'), record);
});

test('failed transient cleanup emits one CLI error and preserves its private ownership record', async (t) => {
  const { dir } = project(t);
  const { record, child } = await endpoint(t, dir, (_, identity) => identity);
  // Simulate a one-shot child whose published socket now belongs to another session.
  const preload = `
    const router = require(${JSON.stringify(path.join(src, 'router'))});
    const { writeOwner } = require(${JSON.stringify(path.join(src, 'processes'))});
    router.runningInstance = async () => null;
    router.fetchRegistry = async () => [];
    require(${JSON.stringify(path.join(src, 'launch'))}).launch = async (opts) => {
      const record = { ...${JSON.stringify(record)}, session: opts.session };
      writeOwner(process.cwd(), record.mode, record.session, record);
      return { ...record, ok: true, launched: true, reused: false };
    };`;
  const { status, result } = await runCli(dir, ['verbs', '--headless'], preload);
  assert.equal(status, 1);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /no published listener confirmed/);
  const [session] = fs.readdirSync(path.join(dir, '.gdli/sessions'));
  assert.equal(readOwner(dir, 'game', session).launch_id, record.launch_id);
  assert.doesNotThrow(() => process.kill(child.pid, 0));
});

test('an invalid shutdown acknowledgement or a still-running instance retains ownership', async (t) => {
  const { dir } = project(t);
  let accept = false;
  const { record, child } = await endpoint(t, dir, (request, identity) => ({
    ...identity, shutdown_requested: accept && request.cmd === '__gdli_shutdown',
  }));
  await assert.rejects(killTracked(dir, 'game'), /not acknowledged/);
  accept = true;
  await assert.rejects(killTracked(dir, 'game'), /acknowledged shutdown but is still running/);
  assert.deepEqual(readOwner(dir, 'game', 'default'), record);
  assert.doesNotThrow(() => process.kill(child.pid, 0));
});

test('independent CLI processes serialize updates to a session and mode', async (t) => {
  const { dir } = project(t);
  const counter = path.join(dir, 'counter');
  fs.writeFileSync(counter, '0');
  const script = `
    const { withModeLock } = require(${JSON.stringify(path.join(src, 'processes'))});
    const fs = require('node:fs');
    withModeLock(process.cwd(), 'game', 'default', async () => {
      const count = Number(fs.readFileSync('counter', 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      fs.writeFileSync('counter', String(count + 1));
    }).catch((err) => { console.error(err); process.exitCode = 1; });`;
  await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, ['-e', script], { cwd: dir })));
  assert.equal(fs.readFileSync(counter, 'utf8'), '6');
  assert.deepEqual(fs.readdirSync(path.join(dir, '.gdli/game.locks')), []);
});

test('a crashed CLI releases its lifecycle claim and a thrown action releases its lock', async (t) => {
  const { dir } = project(t);
  const script = `require(${JSON.stringify(path.join(src, 'processes'))}).withModeLock(
    process.cwd(), 'editor', 'default', () => {
      console.log('locked');
      return new Promise(() => setInterval(() => {}, 1000));
    });`;
  const holder = spawn(process.execPath, ['-e', script], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL'); });
  await once(holder.stdout, 'data');
  const exited = once(holder, 'exit');
  holder.kill('SIGKILL');
  await exited;
  await assert.rejects(withModeLock(dir, 'editor', 'default', () => { throw Error('test failure'); }), /test failure/);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.gdli/editor.locks')), []);
  assert.equal(await withModeLock(dir, 'editor', 'default', () => 123), 123);
});

test('direct child cleanup also terminates its detached descendants', async (t) => {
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
  // Both generations hold the same output pipe. EOF confirms both have released it.
  const closed = once(parent.stdout, 'end').then(() => true);
  assert.equal(await terminateProcess(parent.pid), true);
  assert.equal(await Promise.race([closed, delay(3000, false, { ref: false })]), true);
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
