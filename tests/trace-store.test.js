const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const store = require('../addons/godot_agent_cli/cli/src/trace-store');

const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');
const exec = promisify(execFile);

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-trace-'));
  fs.writeFileSync(path.join(root, 'project.godot'), '');
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}

async function call(cwd, args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], { cwd, env, windowsHide: true });
    return { stdout, stderr, code: 0 };
  } catch ({ stdout, stderr, code }) { return { stdout, stderr, code }; }
}

test('capture starts before parsing, isolates concurrent attempts and preserves output', async (t) => {
  const root = project(t);
  const subdir = path.join(root, 'game');
  fs.mkdirSync(subdir);
  const args = ['--json', 'inspect', '--port', 'SECRET-invalid-port'];
  const baseline = await call(subdir, args, { GDLI_TRACE: '0' });
  assert.equal(baseline.code, 1);
  assert.deepEqual(store.readEvents(root), []);
  store.setEnabled(root, true);
  const environment = { GDLI_TRACE: '', GDLI_TRACE_SOURCE: 'test', CODEX_THREAD_ID: 'chat-a', CODEX_TOOL_CALL_ID: 'tool-a' };
  const calls = await Promise.all(Array.from({ length: 6 }, () => call(subdir, args, environment)));
  for (const result of calls) assert.deepEqual(result, baseline);
  const records = store.readEvents(root);
  assert.equal(records.length, 6);
  assert.equal(new Set(records.map(row => row.id)).size, 6);
  for (const row of records) {
    assert.equal(row.verb, 'inspect');
    assert.equal(row.cliVersion, require('../addons/godot_agent_cli/package.json').version);
    assert.equal(row.outcome, 'error');
    assert.equal(row.stage, 'parse');
    assert.equal(row.code, 'client_error');
    assert.equal(row.source, 'test');
    assert.equal(row.threadId, 'chat-a');
    assert.equal(row.toolCallId, 'tool-a');
    assert.ok(row.durationMs >= 0);
    assert.ok(Number.isFinite(Date.parse(row.at)));
  }
  assert.doesNotMatch(JSON.stringify(records), /SECRET|invalid-port/);
  store.setEnabled(root, false);
  await call(subdir, args, { GDLI_TRACE: '' });
  assert.equal(store.readEvents(root).length, 6);
});

test('trace records canonical custom verbs, parser failures and script mode without argument or response data', async (t) => {
  const root = project(t);
  const registry = [{ name: 'cns factory place', target: 'game' }, { name: 'eval', target: 'game' }];
  const server = net.createServer(socket => socket.once('data', data => {
    const { cmd, id, params } = JSON.parse(data);
    const reply = cmd === 'verbs' ? { ok: true, data: registry }
      : params.tokens[0] === 'eval' ? { ok: true, data: 'SECRET-response' }
      : { ok: false, err: { code: 'bad_params', message: 'SECRET-argument', stage: 'parse' },
          trace: { origin: 'project', target: 'editor' } };
    socket.end(JSON.stringify({ id, ...reply }) + '\n');
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const run = args => call(root, ['--json', '--port', String(server.address().port), ...args],
    { GDLI_TRACE: '1', CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '' });
  assert.equal((await run(['cns', 'factory', 'place', 'SECRET-target'])).code, 1);
  assert.equal((await run(['eval', '--file', 'SECRET-scene.gd'])).code, 0);
  assert.equal((await run(['SECRET-unregistered'])).code, 1);
  const records = store.readEvents(root);
  assert.deepEqual(records.map(r => [r.verb, r.stage, r.outcome, r.evalMode]), [
    ['cns factory place', 'parse', 'error', undefined],
    ['eval', 'execute', 'ok', 'file'],
    ['unknown', 'lookup', 'error', undefined],
  ]);
  assert.equal(records[0].target, 'editor'); // Actual endpoint reported by the executing server.
  assert.equal(records[0].verbOrigin, 'project');
  assert.equal(records[1].verbOrigin, undefined); // Older addon omitted registration origin.
  assert.equal(records[1].code, null);
  assert.doesNotMatch(JSON.stringify(records), /SECRET|threadId|toolCallId/);
});

test('unwritable trace directory leaves the underlying operation alone', async (t) => {
  const root = project(t);
  fs.mkdirSync(path.join(root, '.gdli'));
  fs.writeFileSync(path.join(root, '.gdli', 'traces'), 'occupied');
  const baseline = await call(root, ['--json'], { GDLI_TRACE: '0' });
  assert.equal(baseline.code, 0);
  assert.deepEqual(await call(root, ['--json'], { GDLI_TRACE: '1' }), baseline);
});

test('management calls stay outside capture and the legacy failure log', async (t) => {
  const root = project(t);
  const env = { GDLI_TRACE: '1' };
  const before = await call(root, ['--json', 'traces', 'status'], env);
  const after = await call(root, ['traces', 'status', '--json'], env);
  assert.equal(before.code, 0);
  assert.deepEqual(before, after);
  assert.equal(JSON.parse(after.stdout).data.enabled, true);
  assert.equal((await call(root, ['traces', 'SECRET-invalid-command'], env)).code, 1);
  assert.deepEqual(store.readEvents(root), []);
  assert.equal(fs.existsSync(path.join(root, '.gdli', 'failures.log')), false);
});

test('a published start survives interruption and old UTC buckets expire safely', async (t) => {
  const root = project(t);
  const events = path.join(root, '.gdli', 'traces', 'events');
  const old = path.join(events, '2000-01-01');
  fs.mkdirSync(old, { recursive: true });
  const expired = path.join(old, '00000000-0000-0000-0000-000000000000.json');
  fs.writeFileSync(expired, '{}');
  fs.writeFileSync(path.join(old, 'keep.txt'), 'unrelated');
  const storePath = require.resolve('../addons/godot_agent_cli/cli/src/trace-store');
  await exec(process.execPath, ['-e', "require(process.argv[1]).start(process.cwd(), 'inspect')", storePath],
    { cwd: root, env: { ...process.env, GDLI_TRACE: '1' }, windowsHide: true });
  const records = store.readEvents(root);
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'unknown');
  assert.equal(fs.existsSync(expired), false);
  assert.equal(fs.readFileSync(path.join(old, 'keep.txt'), 'utf8'), 'unrelated');
});
