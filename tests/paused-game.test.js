const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { launch } = require('../addons/godot_agent_cli/cli/src/launch');
const { killTracked } = require('../addons/godot_agent_cli/cli/src/processes');
const { send } = require('../addons/godot_agent_cli/cli/src/client');
const { godot, skip } = require('./godot');

test('inspect serves a paused game without advancing gameplay', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-pause-'));
  try {
    const addon = 'addons/godot_agent_cli';
    fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
    fs.writeFileSync(path.join(root, 'project.godot'), [
      'config_version=5', '[application]', 'run/main_scene="res://main.tscn"',
      '[autoload]', 'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'main.tscn'), [
      '[gd_scene load_steps=2 format=3]',
      '[ext_resource type="Script" path="res://main.gd" id="1"]',
      '[node name="Main" type="Node"]', 'script = ExtResource("1")',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'main.gd'), [
      'extends Node', '@export var frames := 0',
      'func _process(_delta: float) -> void:', '\tframes += 1',
      'func pause_game() -> int:', '\tget_tree().paused = true', '\treturn frames',
    ].join('\n'));
    const imported = spawnSync(godot, ['--headless', '--path', root, '--import'], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    assert.equal(imported.status, 0, imported.stderr);
    const game = await launch({ cwd: root, godot, headless: true });
    assert.equal(game.ok, true, game.line);

    async function run(tokens) {
      const reply = await send(game.port, '__gdli_run', { tokens }, undefined, { timeoutMs: 3000 });
      assert.equal(reply.ok, true, JSON.stringify(reply.err));
      return reply.data;
    }
    const framesAtPause = await run(['node', 'call', '.', 'pause_game']);
    assert.ok(framesAtPause > 0);
    await run(['inspect', '--mark', 'paused', '--ticks', '3']);
    const scene = await run(['inspect', '--full']);
    assert.equal(scene['.'].props.frames, framesAtPause);
  } finally {
    await killTracked(root, 'game');
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
