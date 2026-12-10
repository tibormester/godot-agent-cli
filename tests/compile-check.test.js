const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, launch, parseCheckResult } = require('../addons/godot_agent_cli/cli/src/launch');
const { killTracked } = require('../addons/godot_agent_cli/cli/src/processes');
const { godot, skip } = require('./godot');

const prefix = 'GDLI_CHECK_RESULT:';
const badFile = 'res://café.gd';
const cli = path.resolve(__dirname, '../addons/godot_agent_cli/cli/bin/gdli.js');

test('headless checker requires one valid stdout result and a matching exit status', () => {
  const parse = (stdout, code = 0, signal = null) => parseCheckResult({
    stdout, stderr: 'diagnostic from Godot', code, signal,
  });
  assert.deepEqual(parse(prefix + '[]').failures, []);
  assert.deepEqual(parse(prefix + JSON.stringify([badFile]), 1).failures, [badFile]);
  const diagnostics = [{ file: badFile, line: 3, message: 'Identifier not declared.' }];
  assert.deepEqual(parse(prefix + JSON.stringify({ failures: [badFile], diagnostics }), 1).diagnostics, diagnostics);
  for (const result of [
    parse('no result'), parse(prefix + '['), parse(prefix + 'null'), parse(prefix + '{}'),
    parse(prefix + '[3]'), parse(prefix + '[]\n' + prefix + '[]'), parse(prefix + '[]', 1),
    parse(prefix + '["res://broken.gd"]', 0), parse(prefix + '[]', 2), parse(prefix + '[]', null, 'SIGTERM'),
    parse(prefix + '{"failures":[],"diagnostics":[{"file":"res://broken.gd","line":"3","message":"invalid"}]}'),
  ]) {
    assert.match(result.error, /diagnostic from Godot/);
    assert.equal(result.failures, undefined);
  }
  assert.ok(parseCheckResult({ stdout: '', stderr: prefix + '[]', code: 0 }).error);
});

test('Godot checks sibling imports, loaded named classes, and invalid scripts', { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-check-'));
  t.after(async () => {
    await killTracked(root, 'game');
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const addon = 'addons/godot_agent_cli';
  fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
  fs.writeFileSync(path.join(root, 'project.godot'), [
    'config_version=5', '[application]', 'config/name="gdli check fixture"',
    'run/main_scene="res://main.tscn"',
    '[autoload]', 'Active="*res://actors/active.gd"',
    'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'main.tscn'), '[gd_scene format=3]\n[node name="Main" type="Node"]\n');
  fs.mkdirSync(path.join(root, 'actors'));
  fs.writeFileSync(path.join(root, 'actors', 'base.gd'),
    'class_name CheckFixtureBase extends Node\nfunc same() -> CheckFixtureBase:\n\treturn self\n');
  fs.writeFileSync(path.join(root, 'actors', 'active.gd'),
    'extends "base.gd"\nconst Base = preload("base.gd")\n');
  fs.writeFileSync(path.join(root, 'actors', 'class.gd'), [
    'class_name CheckFixtureChild extends CheckFixtureBase',
    'const LIMIT := 5',
    '@export var power := 2.0',
    'signal moved(location: Vector2)',
    'func move(location: Vector2 = Vector2.ZERO) -> Node:',
    '\treturn self',
  ].join('\n'));
  const ignored = path.join(root, 'node_modules');
  fs.mkdirSync(path.join(ignored, 'dependency'), { recursive: true });
  fs.writeFileSync(path.join(ignored, '.gdignore'), '');
  fs.writeFileSync(path.join(ignored, 'dependency', 'broken.gd'), 'extends "missing.gd"\n');

  const imported = spawnSync(godot, ['--headless', '--path', root, '--import'], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  const options = { cwd: root, godot, json: true };
  const clean = await check(options);
  assert.deepEqual(clean.failures, [], JSON.stringify(clean));
  const badPath = path.join(root, 'café.gd');
  fs.writeFileSync(badPath, 'extends Node\nfunc run() -> int:\n\treturn MissingFixtureIdentifier\n');
  const broken = await check(options);
  assert.deepEqual(broken.failures, [badFile], JSON.stringify(broken));
  assert.ok(broken.errLines.some((line) => line.includes('MissingFixtureIdentifier')));
  assert.deepEqual(broken.diagnostics.map(({ file, line }) => [file, line]), [[badFile, 3]]);
  assert.match(broken.diagnostics[0].message, /MissingFixtureIdentifier/);

  fs.rmSync(badPath);
  const started = await launch({ ...options, headless: true });
  assert.equal(started.ok, true, started.line);
  function command(exitCode, ...args) {
    const result = spawnSync(process.execPath, [cli, '--json', '--port', String(started.port), '--timeout', '10s', ...args], {
      cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
      env: { ...process.env, GDLI_TRACE: '0' },
    });
    assert.equal(result.status, exitCode, result.error || result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  }

  const liveFile = 'res://actors/active.gd';
  const active = path.join(root, 'actors', 'active.gd');
  const saved = fs.readFileSync(active, 'utf8');
  fs.appendFileSync(active, 'func run() -> int:\n\treturn MissingLiveIdentifier\n');
  const live = command(1, 'check', '--game');
  assert.deepEqual(live.failures, [liveFile]);
  assert.deepEqual(live.diagnostics.map(({ file, line }) => [file, line]), [[liveFile, 4]]);
  assert.match(live.diagnostics[0].message, /MissingLiveIdentifier/);

  fs.writeFileSync(active, saved);
  assert.deepEqual(command(0, 'check', '--game').data.diagnostics, []);
  const projectClass = command(0, 'class', 'info', 'CheckFixtureChild').data;
  assert.deepEqual(projectClass.inheritance, ['CheckFixtureBase', 'Node', 'Object']);
  assert.equal(projectClass.script, 'res://actors/class.gd');
  assert.equal(projectClass.constants.LIMIT, 5);
  assert.equal(projectClass.properties.find(({ name }) => name === 'power').default, 2);
  const method = projectClass.methods.find(({ name }) => name === 'move');
  assert.equal(method.returns.class_name, 'Node');
  assert.equal(method.args[0].type, 'Vector2');
  assert.deepEqual(method.args[0].default, { __t: 'Vector2', v: [0, 0] });
  assert.ok(projectClass.signals.includes('moved'));
  assert.equal(projectClass.signal_details.find(({ name }) => name === 'moved').args[0].name, 'location');
  assert.ok(projectClass.methods.some(({ name }) => name === 'same'));
  const native = command(0, 'class', 'info', 'Node', '--filter', 'get_child_count').data;
  assert.equal(native.parent, 'Object');
  assert.deepEqual(native.methods.map(({ name }) => name), ['get_child_count']);

  fs.writeFileSync(path.join(root, 'actors', 'late.gd'), 'class_name CheckFixtureLate extends Node\n');
  assert.equal(command(0, 'class', 'info', 'CheckFixtureLate').data.script, 'res://actors/late.gd');
  const missing = command(1, 'class', 'info', 'checkfixturechild');
  assert.match(missing.error.message, /CheckFixtureChild/);

  // Exercise the child exit-status path even if a broken checker emits an otherwise valid sentinel.
  fs.writeFileSync(path.join(root, 'addons/godot_agent_cli/tools/check.gd'),
    'extends SceneTree\nfunc _initialize() -> void:\n\tprint("GDLI_CHECK_RESULT:[]")\n\tquit(1)\n');
  assert.match((await check(options)).error, /exited with status 1/);
});
