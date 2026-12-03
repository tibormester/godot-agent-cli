const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { send } = require('../addons/godot_agent_cli/cli/src/client');
const { launch } = require('../addons/godot_agent_cli/cli/src/launch');
const { isRunning, killTracked } = require('../addons/godot_agent_cli/cli/src/processes');
const { godot, skip } = require('./godot');

test('editor scene commands report what was opened and written', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-editor-scenes-'));
  const addon = 'addons/godot_agent_cli';
  const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');
  const options = { cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true };
  let editor;
  try {
    fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
    fs.writeFileSync(path.join(root, 'project.godot'), [
      'config_version=5', '[application]', 'run/main_scene="uid://bnf1v0q7hat9a"',
      '[editor_plugins]', 'enabled=PackedStringArray("res://addons/godot_agent_cli/plugin.cfg")',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'main.tscn'), [
      '[gd_scene format=3 uid="uid://bnf1v0q7hat9a"]', '[node name="Main" type="Node"]',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'notes.txt'), 'existing text');
    const imported = spawnSync(godot, ['--headless', '--path', root, '--import'], options);
    assert.equal(imported.status, 0, imported.stderr);
    editor = await launch({ cwd: root, godot, headless: true, editor: true });
    assert.ok(editor.ok, editor.line);

    async function command(ok, ...tokens) {
      const result = await send(editor.port, '__gdli_run', { tokens });
      assert.equal(result.ok, ok, JSON.stringify(result));
      return ok ? result.data : result.err;
    }
    await command(true, 'scene', 'load', '--main');
    assert.equal((await command(true, 'scene', 'tree')).name, 'Main');
    const missing = spawnSync(process.execPath, [cli, '--editor', '--port', String(editor.port),
      '--json', 'scene', 'load', 'res://absent.tscn'], options);
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    assert.equal(JSON.parse(missing.stdout).error.code, 'not_found');
    assert.equal((await command(false, 'scene', 'load', 'res://notes.txt')).code, 'handler_error');
    assert.equal((await command(true, 'scene', 'tree')).name, 'Main');

    assert.equal((await command(false, 'scene', 'save', '--path', 'res://absent/copy.tscn')).code, 'not_found');
    assert.equal(fs.existsSync(path.join(root, 'absent', 'copy.tscn')), false);
    assert.equal((await command(false, 'scene', 'save', '--path', 'res://notes.txt')).code, 'handler_error');
    assert.equal(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'existing text');
    await command(true, 'scene', 'save', '--path', 'res://copy.tscn');
    assert.match(fs.readFileSync(path.join(root, 'copy.tscn'), 'utf8'), /name="Main"/);
    await command(true, 'node', 'add', '.', 'Node', '--name', 'SavedChild');
    assert.equal((await command(true, 'scene', 'save')).saved, 'res://copy.tscn');
    const saved = fs.readFileSync(path.join(root, 'copy.tscn'), 'utf8');
    assert.match(saved, /name="SavedChild"/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'main.tscn'), 'utf8'), /SavedChild/);

    // A no-op rewrite is still verifiable when the filesystem can record its new timestamp.
    const earlier = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(root, 'copy.tscn'), earlier, earlier);
    await command(true, 'scene', 'save');

    // Godot emits scene_saved even if it could not serialize into an existing file of this type.
    const canCheckDirty = await command(true, 'eval', '_srv.editor_interface().has_method("get_unsaved_scenes")');
    await command(true, 'node', 'set', '.', 'scene_file_path', '"res://notes.txt"');
    assert.equal((await command(false, 'scene', 'save')).code, canCheckDirty ? 'handler_error' : 'save_unconfirmed');
    assert.equal(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'existing text');
    await command(true, 'node', 'set', '.', 'scene_file_path', '"res://copy.tscn"');

    // A pre-existing destination can also survive an editor rejection unchanged.
    await command(true, 'node', 'set', 'SavedChild', 'scene_file_path', '"res://copy.tscn"');
    assert.equal((await command(false, 'scene', 'save')).code, 'handler_error');
    assert.equal(fs.readFileSync(path.join(root, 'copy.tscn'), 'utf8'), saved);
  } finally {
    if (editor?.ok) {
      // This fixture deliberately leaves a cyclic, unsaved scene and cannot accept a quit dialog.
      await send(editor.port, 'eval', { code: '_srv.get_tree().quit.call_deferred()\nreturn true' });
      const deadline = Date.now() + 5000;
      while (isRunning(editor.pid) && Date.now() < deadline) await delay(50);
    }
    await killTracked(root, 'editor');
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
