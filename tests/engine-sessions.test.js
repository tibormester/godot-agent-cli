const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { send } = require('../addons/godot_agent_cli/cli/src/client');
const { godot, skip } = require('./godot');

test('Godot only shuts down the identified session and preserves unsaved editor work', { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-engine-sessions-'));
  const addon = 'addons/godot_agent_cli';
  const children = [];
  const engine = process.platform === 'win32' && /_console\.exe$/i.test(godot) &&
    fs.existsSync(godot.replace(/_console\.exe$/i, '.exe')) ? godot.replace(/_console\.exe$/i, '.exe') : godot;
  async function start(session, mode, launchId, { launchedMode = mode, transient = false } = {}) {
    const directory = session === 'default' ? path.join(root, '.gdli') : path.join(root, '.gdli/sessions', session);
    fs.mkdirSync(directory, { recursive: true });
    if (launchId && mode === launchedMode) fs.writeFileSync(path.join(directory, `${mode}-${launchId}.port`), '');
    const child = spawn(engine, ['--headless', '--path', root, ...(mode === 'editor' ? ['--editor'] : [])], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GDLI_SESSION: session, GDLI_LAUNCH_ID: launchId, GDLI_LAUNCH_MODE: launchedMode,
        GDLI_TRANSIENT: transient ? '1' : '0' },
    });
    const exited = once(child, 'exit');
    children.push({ child, exited });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const file = path.join(directory, mode + '.port');
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (fs.existsSync(file) && Number(fs.readFileSync(file, 'utf8'))) {
        const port = Number(fs.readFileSync(file, 'utf8'));
        const command = (cmd, params, options) => send(port, cmd, params, undefined, { timeoutMs: 4000, ...options });
        const ready = await command('__gdli_ready');
        assert.equal(ready.ok, true);
        assert.equal(ready.data.pid, child.pid);
        assert.equal(path.resolve(ready.data.project), path.resolve(root));
        assert.deepEqual([ready.data.mode, ready.data.session, ready.data.port], [mode, session, port]);
        return { command, exited, file, identity: ready.data };
      }
      await delay(50);
    }
    assert.fail('Engine failed to publish ' + file + '\n' + output);
  }
  async function stopped(instance) {
    const result = await Promise.race([instance.exited, delay(5000, null, { ref: false })]);
    assert.deepEqual(result, [0, null], 'the engine should exit normally');
    assert.equal(fs.existsSync(instance.file), false);
  }

  try {
    fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
    fs.writeFileSync(path.join(root, 'project.godot'), [
      'config_version=5', '[application]', 'run/main_scene="res://main.tscn"',
      '[autoload]', 'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"',
      '[editor_plugins]', 'enabled=PackedStringArray("res://addons/godot_agent_cli/plugin.cfg")',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'main.tscn'), '[gd_scene format=3]\n[node name="Main" type="Node"]\n');
    const imported = spawnSync(engine, ['--headless', '--path', root, '--import'], {
      encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    assert.equal(imported.status, 0, imported.stderr);
    await t.test('invalid environment session names publish no endpoint', () => {
      for (const session of ['../escape', 'con', 'A'.repeat(49)]) {
        const run = spawnSync(engine, ['--headless', '--path', root, '--quit-after', '2'], {
          encoding: 'utf8', windowsHide: true, timeout: 10000, env: { ...process.env, GDLI_SESSION: session },
        });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stderr, /invalid GDLI_SESSION/);
        assert.doesNotMatch(run.stdout, /GodotAgentCli: listening/);
      }
      assert.equal(fs.existsSync(path.join(root, '.gdli/escape')), false);
      assert.equal(fs.existsSync(path.join(root, '.gdli/game.port')), false);
    });
    await t.test('running games validate identity and isolate their discovery files', async () => {
      const manual = await start('default', 'game', '');
      const owned = await start('playtest', 'game', randomUUID());
      assert.equal(manual.identity.launch_id, '');
      assert.notEqual(owned.identity.launch_id, '');
      const reserved = path.join(path.dirname(owned.file), `game-${owned.identity.launch_id}.port`);
      assert.equal(Number(fs.readFileSync(reserved)), owned.identity.port);
      const args = { parent: '.', type: 'Node', name: 'WrongTarget' };
      for (const expect of [manual.identity, { ...owned.identity, project: root + '-other' }, {}]) {
        const guarded = await owned.command('node add', args, { expect });
        assert.equal(guarded.err.code, 'ownership_mismatch');
      }
      const tree = await owned.command('scene tree', {}, { expect: owned.identity });
      assert.deepEqual(tree.data.children, []);
      assert.equal((await manual.command('__gdli_shutdown', manual.identity)).err.code, 'ownership_mismatch');
      for (const wrong of [{}, { pid: manual.identity.pid }, { mode: 'editor' }, { session: 'default' }, { launch_id: '' }]) {
        const params = Object.keys(wrong).length ? { ...owned.identity, ...wrong } : wrong;
        assert.equal((await owned.command('__gdli_shutdown', params)).err.code, 'ownership_mismatch');
      }
      assert.deepEqual((await owned.command('__gdli_shutdown', owned.identity)).data,
        { ...owned.identity, shutdown_requested: true });
      await stopped(owned);
      assert.equal(Number(fs.readFileSync(manual.file)), manual.identity.port);
      assert.equal((await manual.command('inspect')).ok, true);
      const invalidFormat = await manual.command('screenshot', { format: 'jpeg' });
      assert.equal(invalidFormat.err?.code, 'bad_params');
    });
    await t.test('an editor child game inherits the session without the editor shutdown identity', async () => {
      const childGame = await start('editor-play', 'game', randomUUID(), { launchedMode: 'editor' });
      assert.equal(childGame.identity.launch_id, '');
      assert.equal((await childGame.command('__gdli_shutdown', childGame.identity)).err.code, 'ownership_mismatch');
    });
    await t.test('a clean editor exits through its own quit flow', async () => {
      const editor = await start('clean', 'editor', randomUUID());
      assert.equal((await editor.command('scene load', { path: 'res://main.tscn' })).ok, true);
      assert.equal((await editor.command('node get', { path: '.' })).ok, true);
      const reply = await editor.command('__gdli_shutdown', editor.identity);
      assert.deepEqual(reply.data, { ...editor.identity, shutdown_requested: true }, JSON.stringify(reply.err));
      await stopped(editor);
    });
    await t.test('a headless game verb borrows the editor registry and cleans up its game', async () => {
      const session = 'headless-routing';
      const editor = await start(session, 'editor', randomUUID());
      const sessions = path.join(root, '.gdli', 'sessions');
      const original = fs.readdirSync(sessions).sort();
      const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');
      for (const [action, status] of [['ui_accept', 0], ['no_such_input_action', 1]]) {
        const result = spawnSync(process.execPath, [cli, 'act', action, '--headless', '--json'], {
          cwd: root, env: { ...process.env, GODOT_BIN: engine, GDLI_SESSION: session },
          encoding: 'utf8', windowsHide: true, timeout: 20000,
        });
        assert.equal(result.status, status, result.stdout + result.stderr);
        const reply = JSON.parse(result.stdout);
        assert.equal(reply.ok, status === 0);
        if (status === 1) assert.equal(reply.error.code, 'bad_params');
        assert.deepEqual(fs.readdirSync(sessions).sort(), original);
        assert.equal(fs.existsSync(path.join(sessions, session, 'game.owner.json')), false);
      }
      assert.equal((await editor.command('__gdli_ready')).data.pid, editor.identity.pid);
      assert.equal((await editor.command('__gdli_shutdown', editor.identity)).ok, true);
      await stopped(editor);
    });
    await t.test('a dirty editor keeps its open scene and original file', async () => {
      const editor = await start(`auto-${randomUUID()}`, 'editor', randomUUID());
      assert.equal((await editor.command('scene load', { path: 'res://main.tscn' })).ok, true);
      const dirty = await editor.command('node add', { parent: '.', type: 'Node', name: 'Unsaved' });
      assert.equal(dirty.data.name, 'Unsaved', JSON.stringify(dirty.err));
      assert.equal((await editor.command('__gdli_shutdown', editor.identity)).data.shutdown_requested, true);
      await delay(300);
      // Retrying a quit request must also leave the editor's save decision pending.
      assert.equal((await editor.command('__gdli_shutdown', editor.identity)).data.shutdown_requested, true);
      assert.equal((await editor.command('scene tree')).data.children[0].name, 'Unsaved');
      assert.doesNotMatch(fs.readFileSync(path.join(root, 'main.tscn'), 'utf8'), /Unsaved/);
    });
    await t.test('an untitled scene must be saved or closed in the editor', async () => {
      const editor = await start('untitled', 'editor', randomUUID(), { transient: true });
      const created = await editor.command('eval', { code: [
        'if EditorInterface.get_edited_scene_root() != null:', '\tEditorInterface.close_scene()',
        'var node := Node2D.new()', 'node.name = "Untitled"', 'EditorInterface.add_root_node(node)',
        'return {"id": str(node.get_instance_id()), "path": node.scene_file_path}',
      ].join('\n') });
      assert.equal(created.data.path, '', JSON.stringify(created.err));
      assert.match(created.data.id, /^\d+$/);
      const reply = await editor.command('__gdli_shutdown', editor.identity);
      assert.equal(reply.err?.code, 'manual_close', JSON.stringify(reply));
      // Godot can restore a different active tab while starting. Check the unsaved
      // object itself so this also exercises an untitled scene in a background tab.
      const preserved = await editor.command('eval', { code: [
        `var node := instance_from_id(int("${created.data.id}")) as Node`,
        'return [str(node.name), node.scene_file_path] if node != null else null',
      ].join('\n') });
      assert.deepEqual(preserved.data, ['Untitled', ''], JSON.stringify(preserved.err));
    });
    await t.test('a private one-shot editor exits with its unsaved changes in memory', async () => {
      const editor = await start(`auto-${randomUUID()}`, 'editor', randomUUID(), { transient: true });
      assert.equal((await editor.command('scene load', { path: 'res://main.tscn' })).ok, true);
      const edit = await editor.command('node add', { parent: '.', type: 'Node', name: 'OneShotEdit' });
      assert.equal(edit.data.name, 'OneShotEdit');
      const rejected = await editor.command('__gdli_shutdown', { ...editor.identity, launch_id: 'other' });
      assert.equal(rejected.err.code, 'ownership_mismatch');
      assert.deepEqual((await editor.command('__gdli_shutdown', editor.identity)).data,
        { ...editor.identity, shutdown_requested: true });
      await stopped(editor);
      assert.doesNotMatch(fs.readFileSync(path.join(root, 'main.tscn'), 'utf8'), /OneShotEdit/);
    });
  } finally {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
