const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const store = require('../addons/godot_agent_cli/cli/src/trace-store');
const { setCaptureParameters } = require('../addons/godot_agent_cli/cli/src/trace-privacy');
const { godot, skip } = require('./godot');

const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');
const exec = promisify(execFile);

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-trace-'));
  fs.writeFileSync(path.join(root, 'project.godot'), '');
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}

// Harness markers this suite doesn't intend to set leak in from whatever
// shell happens to run these tests (e.g. a Claude Code or Codex session
// developing GDLI itself sets its own CLAUDECODE/CODEX_* vars); without
// clearing them first, trace-harness.js's real multiple-harness-detected
// guard fires here instead of the single harness each test means to select.
// Mirrors the sanitizing filter trace-harness.test.js already uses.
const harnessMarker = /^(?:CODEX_|CLAUDE|OPENCODE|PI_|AI_AGENT$)/i;
async function call(cwd, args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const key of Object.keys(env)) if (harnessMarker.test(key) && !Object.hasOwn(extraEnv, key)) delete env[key];
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], { cwd, env, windowsHide: true });
    return { stdout, stderr, code: 0 };
  } catch ({ stdout, stderr, code }) { return { stdout, stderr, code }; }
}

test('capture starts before parsing, isolates concurrent attempts and preserves output', async (t) => {
  const root = project(t);
  const subdir = path.join(root, 'game');
  fs.mkdirSync(subdir);
  const args = ['--json', 'inspect', '--port', 'invalid-port'];
  const baseline = await call(subdir, args, { GDLI_TRACE: '0' });
  assert.equal(baseline.code, 1);
  assert.deepEqual(store.readEvents(root), []);
  store.setEnabled(root, true);
  setCaptureParameters(root, true);
  const environment = { GDLI_TRACE: '', GDLI_TRACE_SOURCE: 'test', CODEX_THREAD_ID: 'chat-a', CODEX_TOOL_CALL_ID: 'tool-a' };
  const calls = await Promise.all(Array.from({ length: 6 }, () => call(subdir, args, environment)));
  for (const result of calls) assert.deepEqual(result, baseline);
  const records = store.readEvents(root);
  assert.equal(records.length, 6);
  assert.equal(new Set(records.map(row => row.id)).size, 6);
  for (const row of records) {
    assert.equal(row.verb, 'inspect');
    assert.equal(row.command, 'gdli --json inspect --port invalid-port');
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
  store.setEnabled(root, false);
  await call(subdir, args, { GDLI_TRACE: '' });
  assert.equal(store.readEvents(root).length, 6);
});

test('trace records invocation arguments and script mode without response data', async (t) => {
  const root = project(t);
  setCaptureParameters(root, true);
  const registry = [{ name: 'cns factory place', target: 'game' }, { name: 'eval', target: 'game' }];
  const sent = [];
  const server = net.createServer(socket => socket.once('data', data => {
    const { cmd, id, params } = JSON.parse(data);
    if (cmd === '__gdli_run') sent.push(params.tokens);
    const reply = cmd === 'verbs' ? { ok: true, data: registry }
      : params.tokens[0] === 'eval' ? { ok: true, data: 'SECRET-response' }
      : { ok: false, err: { code: 'bad_params', message: 'SECRET-argument', stage: 'parse' },
          trace: { origin: 'project', target: 'editor' } };
    socket.end(JSON.stringify({ id, ...reply }) + '\n');
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const run = args => call(root, ['--json', '--port', String(server.address().port), ...args],
    { GDLI_TRACE: '1', GDLI_SESSION: 'default', CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '' });
  assert.equal((await run(['cns', 'factory', 'place', 'red target'])).code, 1);
  assert.equal((await run(['eval', '--file', 'res://scene.gd'])).code, 0);
  assert.equal((await run(['unregistered'])).code, 1);
  const script = 'var phrase = "--intent";\nreturn phrase';
  assert.equal((await run(['--intent', 'Probe syntax', 'eval', script, '--entry', '--intent', '--', '--intent', 'literal', '--json'])).code, 0);
  assert.deepEqual(sent.at(-1), ['eval', script, '--entry', '--intent', '--', '--intent', 'literal']);
  assert.equal((await run(['eval', '@login', '--token', 'SECRET-value', '--password=SECRET-inline', ''])).code, 0);
  assert.deepEqual(sent.at(-1), ['eval', '@login', '--token', 'SECRET-value', '--password=SECRET-inline', '']);
  const records = store.readEvents(root);
  assert.deepEqual(records.map(r => [r.verb, r.stage, r.outcome, r.evalMode]), [
    ['cns factory place', 'parse', 'error', undefined],
    ['eval', 'execute', 'ok', 'file'],
    ['unknown', 'lookup', 'error', undefined],
    ['eval', 'execute', 'ok', 'inline'],
    ['eval', 'execute', 'ok', 'handle'],
  ]);
  assert.equal(records[0].target, 'editor'); // Actual endpoint reported by the executing server.
  assert.equal(records[0].verbOrigin, 'project');
  assert.equal(records[1].verbOrigin, undefined); // Older addon omitted registration origin.
  assert.equal(records[1].code, null);
  assert.ok(records[0].command.endsWith('cns factory place "red target"'));
  assert.ok(records[3].command.includes(JSON.stringify(script)));
  assert.equal(records[3].intent, 'Probe syntax');
  assert.equal(records[4].intent, undefined);
  assert.ok(records[4].command.endsWith('--token [redacted] --password=[redacted] ""'));
  assert.doesNotMatch(JSON.stringify(records), /SECRET|threadId|toolCallId/);
  await run(['cns', 'factory', 'place', '--custom-switch', '--intent=Check placing']);
  assert.deepEqual(sent.at(-1), ['cns', 'factory', 'place', '--custom-switch']);
  assert.equal(store.readEvents(root).at(-1).intent, 'Check placing');
});

test('a headless Godot receives its boolean flags next to both intent forms', { skip }, async (t) => {
  const root = project(t);
  setCaptureParameters(root, true);
  const addon = 'addons/godot_agent_cli';
  fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), {recursive: true});
  fs.writeFileSync(path.join(root, 'project.godot'), [
    'config_version=5', '[application]', 'run/main_scene="res://main.tscn"',
    '[autoload]', 'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'main.tscn'), '[gd_scene format=3]\n[node name="Inventory" type="Control"]\n');
  const env = { GDLI_TRACE: '1', GDLI_TRACE_SOURCE: 'test', GODOT_BIN: godot };
  const inspect = await call(root, ['--headless', '--json', 'inspect', '--ui', '--intent', 'Check inventory UI'], env);
  assert.equal(inspect.code, 0, inspect.stdout + inspect.stderr);
  assert.ok(JSON.parse(inspect.stdout).data['.'].rect);
  const method = await call(root, ['--headless', '--json', 'node', 'call', '.', 'get_name', '--diff', '--intent=Read the root name'], env);
  assert.equal(method.code, 0, method.stdout + method.stderr);
  assert.ok(JSON.parse(method.stdout).diff);
  assert.deepEqual(store.readEvents(root).map(e => e.intent), ['Check inventory UI', 'Read the root name']);
});

test('intent follows the chat, playtest and source, with explicit reset, and never changes gameplay output', async (t) => {
  const root = project(t);
  setCaptureParameters(root, true);
  const env = { GDLI_TRACE: '1', GDLI_SESSION: 'inventory', CODEX_THREAD_ID: 'chat-x', GDLI_TRACE_SOURCE: 'development' };
  const run = (flags = [], overrides = {}) => call(root, ['status', '--json', ...flags], { ...env, ...overrides });
  const expected = await run([], { GDLI_TRACE: '0' });
  assert.deepEqual(await run(['--intent', 'Verify item pickup']), expected);
  assert.deepEqual(await run(), expected);
  await Promise.all([run(['--intent=Inspect menu'], { GDLI_SESSION: 'menu' }),
    run(['--intent=Check crafting'], { CODEX_THREAD_ID: 'chat-y' }),
    run([], { GDLI_TRACE_SOURCE: 'test' })]);
  await run();
  const malformed = await run(['--intent=Do not persist', '--port', 'wrong']);
  assert.equal(malformed.code, 1);
  await run();
  await run(['--intent=']);
  await run();
  const events = store.readEvents(root);
  const sameLane = events.filter(e => e.source === 'development' && e.threadId === 'chat-x' && e.intent !== 'Inspect menu');
  assert.deepEqual(sameLane.map(e => e.intent), ['Verify item pickup', 'Verify item pickup', 'Verify item pickup',
    'Verify item pickup', 'Verify item pickup', undefined, undefined]);
  assert.equal(events.find(e => e.threadId === 'chat-y').intent, 'Check crafting');
  assert.equal(events.find(e => e.source === 'test').intent, undefined);
  assert.ok(events.some(e => e.intent === 'Inspect menu'));
  assert.equal((await run(['--intent'])).code, 1);
  const launch = (flags) => call(root, ['launch', '--json', '--godot', path.join(root, 'missing-godot'), ...flags], env);
  await launch(['--intent', 'Try a clean launch']);
  await run();
  await launch([]);
  await run();
  assert.deepEqual(store.readEvents(root).slice(-4).map(e => e.intent),
    ['Try a clean launch', 'Try a clean launch', undefined, undefined]);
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
