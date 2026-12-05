const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const test = require('node:test');

const run = promisify(execFile);
const cli = path.resolve(__dirname, '../addons/godot_agent_cli/cli/bin/gdli.js');

// A port nobody listens on: connections refuse immediately, simulating "that mode is down"
// without racing for a free ephemeral port.
const CLOSED_PORT = 1;

async function listen(t, mode, project) {
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buffer = '';
    sock.on('data', (chunk) => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const { id } = JSON.parse(buffer);
      const port = server.address().port;
      const data = { pid: process.pid, port, mode, project, session: 'default', launch_id: 'fixture' };
      sock.end(JSON.stringify({ id, ok: true, data }) + '\n');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gdli-logs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.gdli'), { recursive: true });
  return root;
}

function writeLog(root, mode, lineCount) {
  const lines = Array.from({ length: lineCount }, (_, i) => `${mode} line ${i + 1}`);
  return fs.writeFile(path.join(root, '.gdli', `launch-${mode}.log`), lines.join('\n') + '\n');
}

async function gdli(root, env, ...args) {
  const { stdout } = await run(process.execPath, [cli, '--json', ...args], { cwd: root, env, timeout: 10000 });
  return JSON.parse(stdout);
}

test('logs prefers the running game, defaults to 50 lines, and honors --tail', async (t) => {
  const root = await project(t);
  await writeLog(root, 'game', 60);
  await writeLog(root, 'editor', 10);
  const gamePort = await listen(t, 'game', root);
  const env = { ...process.env, GDLI_PORT_GAME: String(gamePort), GDLI_PORT_EDITOR: String(CLOSED_PORT) };
  delete env.GDLI_SESSION;

  const defaultTail = await gdli(root, env, 'logs');
  assert.equal(defaultTail.data.mode, 'game');
  assert.equal(defaultTail.data.lines.length, 50);
  assert.equal(defaultTail.data.lines[0], 'game line 11');
  assert.equal(defaultTail.data.lines[49], 'game line 60');

  const shortTail = await gdli(root, env, 'logs', '--tail', '5');
  assert.deepEqual(shortTail.data.lines, ['game line 56', 'game line 57', 'game line 58', 'game line 59', 'game line 60']);
});

test('logs falls back to the editor when the game is not running', async (t) => {
  const root = await project(t);
  await writeLog(root, 'editor', 3);
  const editorPort = await listen(t, 'editor', root);
  const env = { ...process.env, GDLI_PORT_GAME: String(CLOSED_PORT), GDLI_PORT_EDITOR: String(editorPort) };
  delete env.GDLI_SESSION;

  const result = await gdli(root, env, 'logs');
  assert.equal(result.data.mode, 'editor');
  assert.deepEqual(result.data.lines, ['editor line 1', 'editor line 2', 'editor line 3']);
});

test('--editor forces the editor log even while the game is running', async (t) => {
  const root = await project(t);
  await writeLog(root, 'game', 2);
  await writeLog(root, 'editor', 2);
  const gamePort = await listen(t, 'game', root);
  const editorPort = await listen(t, 'editor', root);
  const env = { ...process.env, GDLI_PORT_GAME: String(gamePort), GDLI_PORT_EDITOR: String(editorPort) };
  delete env.GDLI_SESSION;

  const result = await gdli(root, env, 'logs', '--editor');
  assert.equal(result.data.mode, 'editor');
});

test('logs falls back to whichever log file is newest when nothing is running', async (t) => {
  const root = await project(t);
  await writeLog(root, 'game', 2);
  await writeLog(root, 'editor', 2);
  const now = Date.now();
  await fs.utimes(path.join(root, '.gdli', 'launch-game.log'), new Date(now - 60000), new Date(now - 60000));
  await fs.utimes(path.join(root, '.gdli', 'launch-editor.log'), new Date(now), new Date(now));
  const env = { ...process.env, GDLI_PORT_GAME: String(CLOSED_PORT), GDLI_PORT_EDITOR: String(CLOSED_PORT) };
  delete env.GDLI_SESSION;

  const result = await gdli(root, env, 'logs');
  assert.equal(result.data.mode, 'editor');
});

test('logs reports an error when nothing has ever been launched', async (t) => {
  const root = await project(t);
  const env = { ...process.env, GDLI_PORT_GAME: String(CLOSED_PORT), GDLI_PORT_EDITOR: String(CLOSED_PORT) };
  delete env.GDLI_SESSION;

  await assert.rejects(run(process.execPath, [cli, '--json', 'logs'], { cwd: root, env, timeout: 10000 }), (err) => {
    const reply = JSON.parse(err.stdout);
    assert.equal(reply.ok, false);
    assert.match(reply.error.message, /no logs found/);
    return true;
  });
});

test('--tail rejects a non-positive-integer value', async (t) => {
  const root = await project(t);
  const env = { ...process.env, GDLI_PORT_GAME: String(CLOSED_PORT), GDLI_PORT_EDITOR: String(CLOSED_PORT) };
  delete env.GDLI_SESSION;

  await assert.rejects(run(process.execPath, [cli, '--json', 'logs', '--tail', 'abc'], { cwd: root, env, timeout: 10000 }), (err) => {
    const reply = JSON.parse(err.stdout);
    assert.equal(reply.ok, false);
    assert.match(reply.error.message, /--tail expects a positive integer/);
    return true;
  });
});
