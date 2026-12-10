const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const test = require('node:test');
const { send, getConnectRetryCount } = require('../addons/godot_agent_cli/cli/src/client');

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

async function registryFixture(t, name, target, mode = 'game', help = 'read a value') {
  const requests = [];
  let connections = 0;
  const verb = { name, target, module: 'demo', help };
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

test('auto dispatch reuses the verified editor after one unsuccessful game probe', async (t) => {
  const other = await registryFixture(t, 'other', 'auto', 'editor');
  const editor = await registryFixture(t, 'demo read', 'auto', 'editor');
  const command = await cliCommand(t, other.port, editor.port);
  assert.deepEqual(await command('demo', 'read'), ['demo', 'read']);
  assert.equal(other.connections, 1);
  assert.equal(editor.connections, 3);
  assert.deepEqual(editor.requests, ['verbs', '__gdli_run']);
});

test('a leading --foreground controls launch while a project command keeps its own flag', async (t) => {
  const game = await registryFixture(t, 'demo read', 'game');
  const command = await cliCommand(t, game.port, 0);
  assert.deepEqual(await command('--foreground', 'demo', 'read'), ['demo', 'read']);
  assert.deepEqual(await command('demo', 'read', '--foreground'), ['demo', 'read', '--foreground']);
});

test('large JSON results are written completely when the CLI is piped', async (t) => {
  const selected = await registryFixture(t, 'read', 'auto', 'game', 'café'.repeat(50000));
  const command = await cliCommand(t, selected.port, selected.port);
  assert.deepEqual(await command('verbs'), [selected.verb]);
});

test('screenshot --diff --data includes the saved file details', async (t) => {
  const bytes = Buffer.from('screenshot fixture');
  const port = await listen(t, (socket) => socket.once('data', (line) => {
    const { id, cmd } = JSON.parse(line);
    const reply = cmd === 'verbs'
      ? { data: [{ name: 'screenshot', target: 'auto' }] }
      : { data: { format: 'png', width: 12, height: 8, b64: bytes.toString('base64') }, diff: {} };
    socket.end(JSON.stringify({ id, ok: true, ...reply }) + '\n');
  }));
  const command = await cliCommand(t, port, port);
  const dest = path.join(projects.get(t), 'capture.png');
  assert.deepEqual(await command('screenshot', '--port', String(port), '--out', dest, '--diff', '--data'),
    { path: dest, width: 12, height: 8 });
  assert.deepEqual(await fs.readFile(dest), bytes);
});

test('screenshot --path is accepted as a synonym for --out', async (t) => {
  const bytes = Buffer.from('path alias fixture');
  const port = await listen(t, (socket) => socket.once('data', (line) => {
    const { id, cmd } = JSON.parse(line);
    const reply = cmd === 'verbs'
      ? { data: [{ name: 'screenshot', target: 'auto' }] }
      : { data: { format: 'webp', width: 4, height: 4, b64: bytes.toString('base64') } };
    socket.end(JSON.stringify({ id, ok: true, ...reply }) + '\n');
  }));
  const command = await cliCommand(t, port, port);
  const dest = path.join(projects.get(t), 'via-path.webp');
  assert.deepEqual(await command('screenshot', '--port', String(port), '--path', dest),
    { path: dest, width: 4, height: 4 });
  assert.deepEqual(await fs.readFile(dest), bytes);
});

test('launch and check both report a running older addon', async (t) => {
  const port = await listen(t, (socket) => {
    socket.once('data', (bytes) => {
      const request = JSON.parse(bytes);
      assert.equal(request.cmd, '__gdli_ready');
      const data = { pid: process.pid, port, mode: 'game', launch_id: '' };
      socket.end(JSON.stringify({ id: request.id, ok: true, data }) + '\n');
    });
  });
  const command = await cliCommand(t, port, port);
  for (const verb of ['launch', 'check']) {
    await assert.rejects(command(verb, '--game', '--godot', process.execPath), (err) => {
      assert.match(JSON.parse(err.stdout).error.message, /older GDLI addon.*gdli install/);
      return true;
    });
  }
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

test('a timed-out loopback connection is replaced before sending the command', async (t) => {
  let requests = 0;
  const port = await listen(t, (sock) => sock.once('data', () => {
    requests++;
    sock.end('{"ok":true}\n');
  }));
  const connect = net.Socket.prototype.connect;
  let attempts = 0;
  const retries = getConnectRetryCount();
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    if (++attempts === 1) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })));
      return this;
    }
    return connect.apply(this, args);
  });
  assert.deepEqual(await send(port, 'click', {}, undefined, { timeoutMs: 1000 }), { ok: true });
  assert.equal(attempts, 2);
  assert.equal(requests, 1);
  assert.equal(getConnectRetryCount() - retries, 1);
});

test('a stalled loopback handshake is retried within the original deadline', async (t) => {
  let requests = 0;
  const port = await listen(t, (sock) => sock.once('data', () => {
    requests++;
    sock.end('{"ok":true}\n');
  }));
  const connect = net.Socket.prototype.connect;
  let attempts = 0;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    if (++attempts === 1) return this;
    return connect.apply(this, args);
  });
  assert.deepEqual(await send(port, 'click', {}, undefined, { timeoutMs: 1000 }), { ok: true });
  assert.equal(attempts, 2);
  assert.equal(requests, 1);
});

test('a second stalled handshake fails at the request deadline', async (t) => {
  let attempts = 0;
  t.mock.method(net.Socket.prototype, 'connect', function () {
    attempts++;
    return this;
  });
  await assert.rejects(
    send(65535, 'read', {}, undefined, { timeoutMs: 650 }),
    /timed out after 650ms waiting for a connection/,
  );
  assert.equal(attempts, 2);
});

test('partial response traffic cannot extend the response deadline', async (t) => {
  let requests = 0;
  const port = await listen(t, (sock) => {
    // Windows may reset the peer when the client closes with fragments in flight.
    sock.on('error', (err) => assert.equal(err.code, 'ECONNRESET'));
    sock.once('data', () => {
      requests++;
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
  await assert.rejects(send(port, 'read', {}, undefined, { timeoutMs: 150 }), /timed out after 150ms waiting for a response/);
  assert.equal(requests, 1);
});
