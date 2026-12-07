const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { godot, skip } = require('./godot');

test('Godot runtime regressions', { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const addon = 'addons/godot_agent_cli';
  fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'));
  for (const file of ['codec_round_trip.gd', 'node_operations.gd', 'waits.gd', 'input_ref_coordinates.gd', 'input_drag.gd', 'listener_policy.gd', 'listener_policy.tscn']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(root, 'tests', file));
  }
  fs.writeFileSync(path.join(root, 'project.godot'), [
    'config_version=5', '[application]', 'config/name="GDLI runtime tests"',
    '[autoload]', 'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"',
  ].join('\n'));
  function run(...args) {
    const result = spawnSync(godot, ['--headless', '--path', root, ...args], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  }
  run('--import');
  await t.test('codec round trips', () => {
    assert.match(run('--script', 'res://tests/codec_round_trip.gd'), /Passed .* codec round trips/);
  });
  await t.test('node operation responses', () => {
    assert.match(run('--script', 'res://tests/node_operations.gd'), /Passed node operation protocol checks/);
  });
  await t.test('snapshot-free waits through dispatch and the async bridge', () => {
    assert.match(run('--script', 'res://tests/waits.gd'), /Passed snapshot-free wait checks/);
  });
  await t.test('reference clicks and drags', () => {
    assert.match(run('--script', 'res://tests/input_ref_coordinates.gd'), /Passed reference click/);
  });
  await t.test('drag delivery to application input', () => {
    assert.match(run('--script', 'res://tests/input_drag.gd'), /Passed drag event masks/);
  });
  await t.test('development listener', () => {
    assert.match(run('res://tests/listener_policy.tscn'), /preserved its UTF-8 ID/);
  });
  await t.test('background startup removes its override before registering project modules', () => {
    const moduleDir = path.join(root, 'addons', 'startup_check');
    fs.mkdirSync(moduleDir);
    fs.writeFileSync(path.join(moduleDir, 'gdli_module.gd'), [
      'extends RefCounted',
      'func register_into(_server) -> void:',
      '\tprint("Startup override loaded: ", ProjectSettings.get_setting("gdli/startup_check", false))',
      '\tprint("Startup override exists: ", FileAccess.file_exists("res://override.cfg"))',
    ].join('\n'));
    const launchId = '2a919cc0-0a19-4c11-89f4-42c8197c3143';
    const override = `; GDLI temporary window settings for ${launchId}\n[gdli]\nstartup_check=true\n`;
    const overridePath = path.join(root, 'override.cfg');
    fs.writeFileSync(overridePath, override);
    const result = spawnSync(godot, ['--headless', '--path', root, '--quit', 'res://tests/listener_policy.tscn'], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
      env: { ...process.env, GDLI_LAUNCH_ID: launchId, GDLI_BACKGROUND_LAUNCH: '1', GDLI_WINDOW_OVERRIDE: override },
    });
    assert.equal(result.status, 0, result.error || result.stdout + result.stderr);
    assert.match(result.stdout, /Startup override loaded: true/);
    assert.match(result.stdout, /Startup override exists: false/);
    assert.equal(fs.existsSync(overridePath), false);
  });
});
