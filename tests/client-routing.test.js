const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const test = require('node:test');
const { send } = require('../addons/godot_agent_cli/cli/src/client');

const run = promisify(execFile);
const cli = path.resolve(__dirname, '../addons/godot_agent_cli/cli/bin/gdli.js');
const projects = new WeakMap();

async function listen(t, onConnection) {
  const server = net.createServer(onConnection);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

async function registryFixture(t, name, target, mode = 'game') {
  const requests = [];
  let connections = 0;
  const verb = { name, target, module: 'demo', help: 'read a value' };
  const port = await listen(t, (sock) => {
    connections++;
    let buffer = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const { id, cmd, params } = JSON.parse(buffer);
      if (cmd === '__gdli_ready') {
        const data = { pid: process.pid, port, mode, project: projects.get(t), session: 'default', launch_id: '' };
        sock.end(JSON.stringify({ id, ok: true, data }) + '\n');
        return;
      }
      requests.push(cmd);
      const data = cmd === 'verbs' ? [verb] : params.tokens;
      sock.end(JSON.stringify({ id, ok: true, data }) + '\n');
    });
  });
  return { port, verb, requests, get connections() { return connections; } };
}

async function cliCommand(t, gamePort, editorPort) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'gdli-routing-'));
  projects.set(t, cwd);
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GDLI_PORT_GAME: String(gamePort), GDLI_PORT_EDITOR: String(editorPort) };
  delete env.GDLI_SESSION;
  return async (...args) => {
    const { stdout } = await run(process.execPath, [cli, '--json', ...args], { cwd, env, timeout: 10000 });
    return JSON.parse(stdout).data;
  };
}

test('--port selects one instance for help, verb discovery and dispatch', async (t) => {
  const other = await registryFixture(t, 'other', 'auto');
  const selected = await registryFixture(t, 'demo read', 'editor');
  const command = await cliCommand(t, other.port, other.port);
  const flags = ['--port', String(selected.port), '--game'];
  assert.deepEqual(await command('help', 'demo', 'read', ...flags), selected.verb);
  assert.deepEqual(await command('verbs', ...flags), [selected.verb]);
  assert.deepEqual(await command('demo', 'read', ...flags), ['demo', 'read']);
  assert.deepEqual(selected.requests, ['verbs', 'verbs', 'verbs', '__gdli_run']);
  assert.equal(other.connections, 0);
});

test('--editor and --game discover and execute against the selected registry', async (t) => {
  // The opposite metadata target verifies that the explicit flag also controls dispatch.
  const game = await registryFixture(t, 'demo game', 'editor');
  const editor = await registryFixture(t, 'demo editor', 'game', 'editor');
  const command = await cliCommand(t, game.port, editor.port);
  for (const [mode, selected] of [['editor', editor], ['game', game]]) {
    const flag = '--' + mode;
    assert.deepEqual(await command('verbs', flag), [selected.verb]);
    assert.deepEqual(await command('help', 'demo', mode, flag), selected.verb);
    assert.deepEqual(await command('demo', mode, flag), ['demo', mode]);
    assert.deepEqual(selected.requests, ['verbs', 'verbs', 'verbs', '__gdli_run']);
    if (mode === 'editor') assert.equal(game.connections, 0);
  }
  assert.deepEqual(await command('verbs'), [game.verb]);
});

test('a running older addon gets an upgrade message before a duplicate launch', async (t) => {
  const port = await listen(t, (socket) => {
    socket.once('data', (bytes) => {
      const request = JSON.parse(bytes);
      assert.equal(request.cmd, '__gdli_ready');
      const data = { pid: process.pid, port, mode: 'game', launch_id: '' };
      socket.end(JSON.stringify({ id: request.id, ok: true, data }) + '\n');
    });
  });
  const command = await cliCommand(t, port, port);
  await assert.rejects(command('launch', '--game', '--godot', process.execPath), (err) => {
    assert.match(JSON.parse(err.stdout).error.message, /older GDLI addon.*gdli install/);
    return true;
  });
  await assert.rejects(fs.stat(path.join(projects.get(t), '.gdli', 'launch-game.log')), { code: 'ENOENT' });
});

test('send decodes a UTF-8 character split across socket reads', async (t) => {
  const data = 'café 🍎';
  const port = await listen(t, (sock) => {
    sock.once('data', async () => {
      const bytes = Buffer.from(JSON.stringify({ ok: true, data }) + '\n');
      const split = bytes.indexOf(Buffer.from('é')) + 1;
      sock.write(bytes.subarray(0, split));
      await delay(40);
      sock.end(bytes.subarray(split));
    });
  });
  assert.deepEqual(await send(port, 'read'), { ok: true, data });
});

test('partial response traffic cannot extend the response deadline', async (t) => {
  const port = await listen(t, (sock) => {
    // Windows may reset the peer when the client closes with fragments in flight.
    sock.on('error', (err) => assert.equal(err.code, 'ECONNRESET'));
    sock.once('data', () => {
      sock.write('{"ok":');
      const fragments = setInterval(() => sock.write(' '), 20);
      const end = setTimeout(() => {
        clearInterval(fragments);
        sock.end('true}\n');
      }, 450);
      sock.once('close', () => {
        clearInterval(fragments);
        clearTimeout(end);
      });
    });
  });
  await assert.rejects(send(port, 'read', {}, undefined, { timeoutMs: 150 }), /timed out after 150ms/);
});
