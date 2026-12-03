const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { check, parseCheckResult } = require('../addons/godot_agent_cli/cli/src/launch');
const { godot, skip } = require('./godot');

const prefix = 'GDLI_CHECK_RESULT:';
const badFile = 'res://café.gd';

test('headless checker requires one valid stdout result and a matching exit status', () => {
  const parse = (stdout, code = 0, signal = null) => parseCheckResult({
    stdout, stderr: 'diagnostic from Godot', code, signal,
  });
  assert.deepEqual(parse(prefix + '[]').failures, []);
  assert.deepEqual(parse(prefix + JSON.stringify([badFile]), 1).failures, [badFile]);
  for (const result of [
    parse('no result'), parse(prefix + '['), parse(prefix + 'null'), parse(prefix + '{}'),
    parse(prefix + '[3]'), parse(prefix + '[]\n' + prefix + '[]'), parse(prefix + '[]', 1),
    parse(prefix + '["res://broken.gd"]', 0), parse(prefix + '[]', 2), parse(prefix + '[]', null, 'SIGTERM'),
  ]) {
    assert.match(result.error, /diagnostic from Godot/);
    assert.equal(result.failures, undefined);
  }
  assert.ok(parseCheckResult({ stdout: '', stderr: prefix + '[]', code: 0 }).error);
});

test('Godot checks sibling imports, loaded named classes, and invalid scripts', { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['core/check_lib.gd', 'tools/check.gd']) {
    const relative = path.join('addons', 'godot_agent_cli', file);
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', relative), path.join(root, relative));
  }
  fs.writeFileSync(path.join(root, 'project.godot'), [
    'config_version=5', '[application]', 'config/name="gdli check fixture"',
    '[autoload]', 'Active="*res://actors/active.gd"',
  ].join('\n'));
  fs.mkdirSync(path.join(root, 'actors'));
  fs.writeFileSync(path.join(root, 'actors', 'base.gd'),
    'class_name CheckFixtureBase extends Node\nfunc same() -> CheckFixtureBase:\n\treturn self\n');
  fs.writeFileSync(path.join(root, 'actors', 'active.gd'),
    'extends "base.gd"\nconst Base = preload("base.gd")\n');
  const ignored = path.join(root, 'node_modules');
  fs.mkdirSync(path.join(ignored, 'dependency'), { recursive: true });
  fs.writeFileSync(path.join(ignored, '.gdignore'), '');
  fs.writeFileSync(path.join(ignored, 'dependency', 'broken.gd'), 'extends "missing.gd"\n');

  const imported = spawnSync(godot, ['--headless', '--path', root, '--import'], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  const options = { cwd: root, godot, json: true };
  const clean = await check(options);
  assert.deepEqual(clean.failures, [], clean.error);
  fs.writeFileSync(path.join(root, 'café.gd'), 'extends "missing.gd"\n');
  const broken = await check(options);
  assert.deepEqual(broken.failures, [badFile], broken.error);
  assert.ok(broken.errLines.some((line) => line.includes('missing.gd')));

  // Exercise the child exit-status path even if a broken checker emits an otherwise valid sentinel.
  fs.writeFileSync(path.join(root, 'addons/godot_agent_cli/tools/check.gd'),
    'extends SceneTree\nfunc _initialize() -> void:\n\tprint("GDLI_CHECK_RESULT:[]")\n\tquit(1)\n');
  assert.match((await check(options)).error, /exited with status 1/);
});
