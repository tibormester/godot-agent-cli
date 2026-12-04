const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { probe, send } = require('../addons/godot_agent_cli/cli/src/client');
const { readEvents } = require('../addons/godot_agent_cli/cli/src/trace-store');
const { godot, skip } = require('./godot');

const exec = promisify(execFile);
const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');

test('named sessions reuse their own game and isolate commands, status, and kill', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-sessions-'));
  const engines = path.join(root, 'engines');
  fs.mkdirSync(engines);
  async function command(session, ...args) {
    const env = { ...process.env, GODOT_BIN: godot, GDLI_TRACE:'1', GDLI_HARNESS:'human' };
    delete env.GDLI_SESSION;
    if (session) env.GDLI_SESSION = session;
    const { stdout } = await exec(process.execPath, [cli, '--json', ...args], {
      cwd: root, env, timeout: 55000, windowsHide: true,
    });
    const result = JSON.parse(stdout);
    assert.ok(result.ok, stdout);
    return result.data;
  }
  try {
    const addon = 'addons/godot_agent_cli';
    fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
    fs.writeFileSync(path.join(root, 'project.godot'), [
      'config_version=5', '[application]', 'run/main_scene="res://main.tscn"',
      '[autoload]', 'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'main.tscn'), [
      '[gd_scene load_steps=2 format=3]', '[ext_resource type="Script" path="res://main.gd" id="1"]',
      '[node name="Main" type="Node"]', 'script = ExtResource("1")',
    ].join('\n'));
    // Count every engine independently of GDLI's tracking and let even an untracked fixture quit.
    fs.writeFileSync(path.join(root, 'main.gd'), [
      'extends Node', 'func _ready() -> void:',
      '\tvar record := FileAccess.open("res://engines/%d" % OS.get_process_id(), FileAccess.WRITE)',
      '\trecord.store_string(str(get_node("/root/GodotAgentCli")._port()))',
      'func _process(_delta: float) -> void:',
      '\tif FileAccess.file_exists("res://stop-fixture"):',
      '\t\tget_tree().quit()',
    ].join('\n'));
    const imported = spawnSync(godot, ['--headless', '--path', root, '--import'], {
      encoding: 'utf8', timeout: 25000, windowsHide: true,
    });
    assert.equal(imported.status, 0, imported.stderr);

    const launches = await Promise.allSettled(['alpha', 'beta', 'alpha'].map((session) =>
      command(session, 'launch', '--headless')));
    for (const result of launches) if (result.status === 'rejected') throw result.reason;
    const [firstAlpha, beta, otherAlpha] = launches.map((result) => result.value);
    assert.deepEqual([firstAlpha.launched, otherAlpha.launched].sort(), [false, true]);
    assert.equal(firstAlpha.pid, otherAlpha.pid);
    assert.equal(firstAlpha.port, otherAlpha.port);
    // New launch settings apply only when creating a process. This scene doesn't exist.
    const repeated = await command('alpha', 'launch', '--scene', 'res://different.tscn');
    assert.equal(repeated.launched, false);
    assert.equal(repeated.reused, true);
    assert.equal(repeated.warning, 'already_running');
    for (const [session, launch] of [['alpha', firstAlpha], ['alpha', otherAlpha],
      ['alpha', repeated], ['beta', beta]]) {
      assert.equal(launch.session, session);
      assert.equal(launch.mode, 'game');
      assert.equal(launch.reused, !launch.launched);
      assert.equal((await send(launch.port, '__gdli_ready')).data.pid, launch.pid);
    }
    assert.equal(repeated.pid, firstAlpha.pid);
    assert.equal(beta.launched, true);
    assert.notEqual(firstAlpha.pid, beta.pid);
    assert.notEqual(firstAlpha.port, beta.port);
    assert.deepEqual(fs.readdirSync(engines).sort(), [String(firstAlpha.pid), String(beta.pid)].sort());

    await command('alpha', 'node', 'add', '.', 'Node', '--name', 'AlphaOnly');
    await command('beta', 'node', 'add', '.', 'Node', '--name', 'BetaOnly');
    for (const [session, child] of [['alpha', 'AlphaOnly'], ['beta', 'BetaOnly']]) {
      assert.deepEqual((await command(session, 'scene', 'tree')).children.map((n) => n.name), [child]);
      assert.equal((await command(session, 'status')).game, true);
    }

    assert.equal((await command('alpha', 'kill', '--game')).killed, true);
    assert.equal(await probe(firstAlpha.port), false);
    // The old alpha port could later be bound by beta. A successful connection is insufficient.
    fs.writeFileSync(path.join(root, '.gdli', 'sessions', 'alpha', 'game.port'), String(beta.port));
    assert.equal((await command('alpha', 'status')).game, false);
    assert.equal((await command('alpha', 'kill', '--game')).killed, false);
    assert.equal((await command('beta', 'status')).game, true);
    assert.equal((await command('beta', 'scene', 'tree')).children[0].name, 'BetaOnly');

    const ordinary = await command(null, 'launch', '--headless');
    assert.notEqual(ordinary.pid, beta.pid);
    assert.equal(Number(fs.readFileSync(path.join(root, '.gdli', 'game.port'), 'utf8')), ordinary.port);
    assert.deepEqual((await command(null, 'scene', 'tree')).children, []);
    assert.equal((await command(null, 'kill', '--game')).killed, true);
    assert.equal(await probe(ordinary.port), false);
    assert.equal((await command('beta', 'kill', '--game')).killed, true);
    assert.equal(await probe(beta.port), false);
    assert.equal((await command('beta', 'status')).game, false);
    const events = readEvents(root);
    for (const session of ['alpha', 'beta', 'default']) {
      const boundaries = events.filter(e => e.gdliSession === session && e.playtestBoundary);
      assert.deepEqual(boundaries.map(e => [e.verb, e.playtestBoundary]), [['launch','start'],['kill','end']]);
    }
  } finally {
    fs.writeFileSync(path.join(root, 'stop-fixture'), '');
    for (const pid of fs.readdirSync(engines)) {
      const port = Number(fs.readFileSync(path.join(engines, pid), 'utf8'));
      const deadline = Date.now() + 3000;
      while (port && await probe(port) && Date.now() < deadline) await delay(40);
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
