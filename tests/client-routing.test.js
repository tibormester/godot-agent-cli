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

async function listen(t, onConnection) {
  const server = net.createServer(onConnection);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('--port selects one instance for help, verb discovery and dispatch', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'gdli-port-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  let otherConnections = 0;
  const otherPort = await listen(t, (sock) => {
    otherConnections++;
    sock.end();
  });
  const requests = [];
  const verb = { name: 'demo read', target: 'editor', module: 'demo', help: 'read a value' };
  const port = await listen(t, (sock) => {
    let buffer = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const { id, cmd, params } = JSON.parse(buffer);
      requests.push(cmd);
      const data = cmd === 'verbs' ? [verb] : params.tokens;
      sock.end(JSON.stringify({ id, ok: true, data }) + '\n');
    });
  });
  async function command(...args) {
    const { stdout } = await run(process.execPath, [cli, '--port', String(port), '--json', ...args], {
      cwd, env: { ...process.env, GDLI_PORT_GAME: String(otherPort), GDLI_PORT_EDITOR: String(otherPort) },
      timeout: 10000,
    });
    return JSON.parse(stdout).data;
  }
  assert.deepEqual(await command('help', 'demo', 'read'), verb);
  assert.deepEqual(await command('verbs'), [verb]);
  assert.deepEqual(await command('demo', 'read'), ['demo', 'read']);
  assert.deepEqual(requests, ['verbs', 'verbs', 'verbs', '__gdli_run']);
  assert.equal(otherConnections, 0);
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
