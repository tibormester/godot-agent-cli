const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const addon = path.resolve(__dirname, '../addons/godot_agent_cli');
const cli = path.join(addon, 'cli/bin/gdli.js');

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, dest: path.join(dir, 'addons/godot_agent_cli') };
}

function install(dir) {
  const stdout = execFileSync(process.execPath, [cli, 'install', '--json'], { cwd: dir });
  return JSON.parse(stdout);
}

test('fresh install supplies the packaged config', (t) => {
  const { dir, dest } = project(t);
  const result = install(dir);
  assert.equal(result.ok, true);
  assert.equal(result.data.overwrote, false);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'config.json')), fs.readFileSync(path.join(addon, 'config.json')));
});

test('reinstall refreshes addon files and preserves the exact project config', (t) => {
  const { dir, dest } = project(t);
  fs.mkdirSync(dest, { recursive: true });
  const configPath = path.join(dest, 'config.json');
  const config = Buffer.from('{\r\n  "disabled": ["eval", "file"]\r\n}\r\n');
  fs.writeFileSync(configPath, config);
  fs.writeFileSync(path.join(dest, 'plugin.gd'), '# old plugin');
  const result = install(dir);
  assert.equal(result.ok, true);
  assert.equal(result.data.overwrote, true);
  assert.deepEqual(fs.readFileSync(configPath), config);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'plugin.gd')), fs.readFileSync(path.join(addon, 'plugin.gd')));
});

test('upgrade supplies the default config when the addon directory exists without one', (t) => {
  const { dir, dest } = project(t);
  fs.mkdirSync(dest, { recursive: true });
  assert.equal(install(dir).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'config.json')), fs.readFileSync(path.join(addon, 'config.json')));
});
