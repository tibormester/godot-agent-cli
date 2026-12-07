const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { launch } = require('../addons/godot_agent_cli/cli/src/launch');
const { send } = require('../addons/godot_agent_cli/cli/src/client');
const { killTracked } = require('../addons/godot_agent_cli/cli/src/processes');
const { godot, skip } = require('./godot');

const exec = promisify(execFile);
const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');

test('failed windowed launches clean up generated overrides and preserve project overrides', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-window-override-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = 'config_version=5\n';
  const projectPath = path.join(root, 'project.godot');
  const overridePath = path.join(root, 'override.cfg');
  const opts = { cwd: root, godot: path.join(root, 'missing-godot') };
  fs.writeFileSync(projectPath, project);

  await assert.rejects(launch(opts), { code: 'ENOENT' });
  assert.equal(fs.existsSync(overridePath), false);
  assert.equal(fs.readFileSync(projectPath, 'utf8'), project);

  const override = '[display]\nwindow/size/viewport_width=640\n';
  fs.writeFileSync(overridePath, override);
  await assert.rejects(launch(opts), { code: 'ENOENT' });
  assert.equal(fs.readFileSync(overridePath, 'utf8'), override);
});

test('Godot launch ownership', { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-readiness-'));
  const dir = path.join(root, '.gdli');
  const old = net.createServer();
  try {
    const addon = 'addons/godot_agent_cli';
    fs.cpSync(path.join(__dirname, '..', addon), path.join(root, addon), { recursive: true });
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, 'project.godot'), [
      'config_version=5', '[application]', 'run/main_scene="res://main.tscn"',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'main.tscn'), [
      '[gd_scene load_steps=2 format=3]',
      '[ext_resource type="Script" path="res://main.gd" id="1"]',
      '[node name="Main" type="Node"]', 'script = ExtResource("1")',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'main.gd'), [
      'extends Node', 'func _ready() -> void:',
      '\twhile not FileAccess.file_exists("res://.gdli/start"):',
      '\t\tawait get_tree().process_frame',
      '\tadd_child(load("res://addons/godot_agent_cli/core/server.gd").new())',
      '\tif FileAccess.file_exists("res://.gdli/redirect"):',
      '\t\tvar port_file := FileAccess.open("res://.gdli/game.port", FileAccess.WRITE)',
      '\t\tport_file.store_string(FileAccess.get_file_as_string("res://.gdli/redirect"))',
    ].join('\n'));
    const imported = spawnSync(godot, ['--headless', '--path', root, '--import'], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    assert.equal(imported.status, 0, imported.stderr);

    // The old instance can answer the handshake correctly for itself. Release the
    // real server only after the launcher has had to reject that identity.
    old.listen(0, '127.0.0.1');
    await once(old, 'listening');
    const stalePort = old.address().port;
    fs.writeFileSync(path.join(dir, 'game.port'), String(stalePort));
    let handshakes = 0;
    old.on('connection', (socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk;
        if (!buffer.includes('\n')) return;
        const request = JSON.parse(buffer);
        const reserved = fs.readdirSync(dir).find((f) => /^game-.+\.port$/.test(f));
        if (request.cmd === '__gdli_ready' && reserved) {
          handshakes++;
          fs.writeFileSync(path.join(dir, 'start'), '');
        }
        socket.end(JSON.stringify({ id: request.id, ok: true, data: {
          launch_id: 'previous-launch', pid: process.pid, mode: 'game', port: stalePort,
          session: 'different-playtest', project: root,
        } }) + '\n');
      });
    });
    await t.test('launch rejects the live stale listener and verifies the new process', async () => {
      const pending = launch({ cwd: root, godot, headless: true });
      const end = Date.now() + 5000;
      let reserved;
      while (!reserved && Date.now() < end) {
        reserved = fs.readdirSync(dir).find((f) => /^game-.+\.port$/.test(f));
        if (!reserved) await delay(10);
      }
      assert.ok(reserved, 'launcher did not reserve its port file');
      fs.writeFileSync(path.join(dir, reserved), String(stalePort));
      const result = await pending;
      assert.equal(result.ok, true, result.line);
      assert.notEqual(result.port, stalePort);
      assert.ok(handshakes > 0);
      const reply = await send(result.port, '__gdli_ready');
      assert.equal(reply.data.pid, result.pid);
      assert.equal(reply.data.mode, 'game');
      assert.equal(reply.data.port, result.port);
      assert.equal(reserved, `game-${reply.data.launch_id}.port`);
      assert.equal(fs.existsSync(path.join(dir, reserved)), false);
      assert.equal(Number(fs.readFileSync(path.join(dir, 'game.port'))), result.port);
    });
    await killTracked(root, 'game');

    await t.test('auto-launch uses its verified port after the shared record changes', async () => {
      fs.writeFileSync(path.join(dir, 'redirect'), String(stalePort));
      fs.writeFileSync(path.join(dir, 'start'), '');
      // Include the official Windows console executable when it ships alongside the engine.
      const consoleExe = godot.replace(/\.exe$/i, '_console.exe');
      const binary = process.platform === 'win32' && fs.existsSync(consoleExe) ? consoleExe : godot;
      const { stdout } = await exec(process.execPath, [cli, 'config', '--game', '--headless',
        '--godot', binary, '--json'], { cwd: root });
      const reply = JSON.parse(stdout);
      assert.equal(reply.ok, true);
      assert.equal(reply.data.instance, 'game');
      assert.notEqual(reply.data.port, stalePort);
      assert.equal(Number(fs.readFileSync(path.join(dir, 'game.port'))), stalePort);
      assert.equal(fs.existsSync(path.join(dir, 'game.owner.json')), false);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'sessions')), []);
    });
  } finally {
    old.close();
    await killTracked(root, 'game');
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
