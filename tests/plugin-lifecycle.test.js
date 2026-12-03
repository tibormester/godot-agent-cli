const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { godot, skip } = require('./godot');

test('disabling the editor plugin unregisters only its own game autoload', { skip }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-plugin-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const addon = 'addons/godot_agent_cli';
  const server = `*res://${addon}/core/server.gd`;
  const uid = fs.readFileSync(path.join(__dirname, '..', addon, 'core/server.gd.uid'), 'utf8').trim();
  const foreign = '*res://other.gd';
  const project = path.join(root, 'project.godot');
  const driver = path.join(root, 'addons/test_driver');
  fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
  fs.mkdirSync(driver);
  fs.writeFileSync(path.join(driver, 'plugin.cfg'), `[plugin]
name="Plugin lifecycle test"
description="Toggles GDLI in the editor"
author="GDLI"
version="1"
script="driver.gd"
`);
  fs.writeFileSync(path.join(driver, 'driver.gd'), `@tool
extends EditorPlugin

func _enter_tree() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 1:
		return
	await get_tree().process_frame
	var enable := args[0] == "enable"
	EditorInterface.set_plugin_enabled("godot_agent_cli", enable)
	if EditorInterface.is_plugin_enabled("godot_agent_cli") != enable:
		get_tree().quit(1)
		return
	# Wait for the editor's queued project settings save before closing it.
	var saved := ConfigFile.new()
	while saved.load("res://project.godot") == OK:
		var plugins: PackedStringArray = saved.get_value("editor_plugins", "enabled")
		if plugins.has("res://addons/godot_agent_cli/plugin.cfg") == enable:
			get_tree().quit()
			return
		await get_tree().create_timer(0.1).timeout
	get_tree().quit(1)
`);
  fs.writeFileSync(path.join(root, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  fs.writeFileSync(path.join(root, 'other.gd'), 'extends Node\nfunc _ready() -> void:\n\tprint("Foreign autoload loaded")\n');
  fs.writeFileSync(project, `config_version=5
[application]
config/name="GDLI plugin lifecycle test"
run/main_scene="res://main.tscn"
[autoload]
GodotAgentCli="${server}"
[editor_plugins]
enabled=PackedStringArray("res://${addon}/plugin.cfg", "res://addons/test_driver/plugin.cfg")
`);

  function run(...args) {
    return execFileSync(godot, ['--headless', '--path', root, ...args], {
      encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
  }
  const toggle = (action) => run('--editor', '--', action);
  const readProject = () => fs.readFileSync(project, 'utf8');
  const gameListener = /GodotAgentCli: listening on \d+ \(game\)/;

  run('--import');
  toggle('disable');
  assert.doesNotMatch(readProject(), /GodotAgentCli=|godot_agent_cli\/plugin.cfg/);
  assert.doesNotMatch(run('--quit-after', '2'), gameListener);

  toggle('enable');
  const enabled = readProject();
  const installed = enabled.includes(`GodotAgentCli="*${uid}"`) ? `*${uid}` : server;
  assert.ok(enabled.includes(`GodotAgentCli="${installed}"`));
  assert.match(run('--quit-after', '2'), gameListener);
  run('--editor', '--quit-after', '4');
  assert.ok(readProject().includes(`GodotAgentCli="${installed}"`));
  toggle('disable');
  assert.doesNotMatch(readProject(), /GodotAgentCli=/);

  fs.writeFileSync(project, enabled.replace(installed, foreign));
  toggle('disable');
  assert.ok(readProject().includes(`GodotAgentCli="${foreign}"`));
  assert.match(run('--quit-after', '2'), /Foreign autoload loaded/);
});
