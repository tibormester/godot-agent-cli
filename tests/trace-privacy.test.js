const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-privacy-'));
  fs.writeFileSync(path.join(root, 'project.godot'), '');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--json'], {
    cwd: root, env: { ...process.env, GDLI_TRACE: '', GDLI_SESSION: 'default' }, encoding: 'utf8',
  });
  const manage = (...args) => {
    const result = run('traces', ...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout).data;
  };
  return { root, run, manage };
}

function localFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? localFiles(file) : [fs.readFileSync(file, 'utf8')];
  });
}

test('a fresh project keeps parameter values out of failure logs, events, packets and HTML', t => {
  const { root, run, manage } = project(t);
  const state = manage('status');
  assert.equal(state.enabled, true);
  assert.equal(state.captureParameters, false);
  assert.equal(run('inspect', '--intent=private-label-example', '--token', 'private-argument-example', '--port', 'wrong').status, 1);
  const packet = manage('prepare');
  assert.ok(packet.packetId);
  manage('view', '--packet', packet.packetId);
  const contents = localFiles(path.join(root, '.gdli')).join('\n');
  assert.doesNotMatch(contents, /private-label-example|private-argument-example/);
  assert.match(contents, /inspect/);
  assert.equal(manage('disable').enabled, false);
  assert.equal(run('inspect', '--token', 'private-without-trace', '--port', 'wrong').status, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(root, '.gdli', 'failures.log'), 'utf8'), /private-without-trace/);
});

test('parameter opt-in checks actual ignore coverage and preserves known-secret masking', t => {
  const { root, run, manage } = project(t);
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(git('init', '--quiet').status, 0);
  assert.equal(manage('parameters', 'on').warnings.length, 2);
  const exclusions = path.join(root, '.gitignore');
  assert.equal(fs.existsSync(exclusions), false);
  fs.writeFileSync(exclusions, '.gdli/\n');
  fs.writeFileSync(path.join(root, '.gdli', '.gdignore'), '');
  assert.deepEqual(manage('status').warnings, []);
  fs.writeFileSync(exclusions, '.gdli/*\n!.gdli/failures.log\n');
  assert.match(manage('status').warnings.join(), /Git protection/);
  fs.writeFileSync(exclusions, '.gdli/\n');
  run('inspect', 'visible-example', '--password=private-secret-example', '--port', 'wrong');
  const log = path.join(root, '.gdli', 'failures.log');
  assert.match(fs.readFileSync(log, 'utf8'), /visible-example/);
  assert.doesNotMatch(localFiles(path.join(root, '.gdli')).join('\n'), /private-secret-example/);
  assert.equal(git('add', '-f', '.gdli/failures.log').status, 0);
  assert.match(manage('status').warnings.join(), /tracked/);
  assert.equal(manage('parameters', 'off').captureParameters, false);
  run('inspect', 'private-after-disable', '--port', 'wrong');
  assert.doesNotMatch(localFiles(path.join(root, '.gdli')).join('\n'), /private-after-disable/);
});

test('a project can opt in fresh checkouts and local parameter preferences take precedence', t => {
  const {root, manage} = project(t);
  const dir = path.join(root, 'addons', 'godot_agent_cli');
  fs.mkdirSync(dir, {recursive:true});
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, '{"captureParameters":true}');
  assert.equal(manage('status').captureParameters, true);
  assert.equal(manage('parameters','off').captureParameters, false);
  assert.equal(manage('status').captureParameters, false);
  assert.equal(manage('parameters','on').captureParameters, true);
  fs.writeFileSync(config, '{}');
  assert.equal(manage('status').captureParameters, true);
});

test('malformed parameter preference fails closed and preserves a user-owned directory', t => {
  const { root, run, manage } = project(t);
  const file = path.join(root, '.gdli', 'traces', 'capture-parameters');
  fs.mkdirSync(file, { recursive: true });
  assert.equal(manage('status').captureParameters, false);
  assert.equal(manage('parameters', 'off').captureParameters, false);
  assert.equal(run('traces', 'parameters', 'on').status, 1);
  assert.equal(run('inspect', 'private-invalid-preference', '--port', 'wrong').status, 1);
  assert.doesNotMatch(localFiles(path.join(root, '.gdli')).join('\n'), /private-invalid-preference/);
  assert.ok(fs.lstatSync(file).isDirectory());
  assert.ok(manage('status').errors.some(e => e.code === 'INVALID_MARKER'));
});

test('capture retries after a disk fault, keeps gameplay quiet, and retains the boundary notice until acknowledged', t => {
  const { root, run, manage } = project(t);
  const traces = path.join(root, '.gdli', 'traces');
  fs.mkdirSync(traces, { recursive: true });
  const blocked = path.join(traces, 'events');
  fs.writeFileSync(blocked, 'user data');
  const result = run('status');
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).ok, true);
  const broken = manage('status');
  assert.equal(broken.writable, false);
  assert.ok(broken.errors.some(e => e.operation === 'start-recording'));
  assert.equal(broken.clearCommand, 'gdli traces status --clear-errors');
  assert.match(run('kill').stderr, /gdli traces status/);
  assert.match(run('launch', '--godot', path.join(root, 'missing-godot')).stderr, /gdli traces status/);
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'user data');
  fs.unlinkSync(blocked);
  assert.equal(run('status').status, 0);
  const recovered = manage('status');
  assert.equal(recovered.writable, true);
  assert.ok(recovered.errors.length);
  assert.deepEqual(manage('status', '--clear-errors').errors, []);
  assert.doesNotMatch(run('kill').stderr, /recording needs attention/);
  assert.ok(manage('prepare').packetId);
});
