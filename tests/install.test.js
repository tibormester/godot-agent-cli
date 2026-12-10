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

test('fresh install supplies both add-ons and preserves the project’s plugin activation settings', (t) => {
  const { dir, dest } = project(t);
  const settings = 'config_version=5\n[editor_plugins]\nenabled=PackedStringArray("res://addons/other/plugin.cfg")\n';
  fs.writeFileSync(path.join(dir, 'project.godot'), settings);
  const result = install(dir);
  assert.equal(result.ok, true);
  assert.equal(result.data.overwrote, false);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'config.json')), fs.readFileSync(path.join(addon, 'config.json')));
  assert.equal(result.data.evolution, path.join(dir, 'addons/gdli_evolution'));
  assert.ok(fs.existsSync(path.join(result.data.evolution, 'worker.js')));
  assert.equal(fs.readFileSync(path.join(dir, 'project.godot'), 'utf8'), settings);
  assert.equal(fs.existsSync(path.join(dir, '.gdli/evolution/last-run.json')), false);
});

test('reinstall refreshes addon files and preserves the exact project config', (t) => {
  const { dir, dest } = project(t);
  fs.mkdirSync(dest, { recursive: true });
  const configPath = path.join(dest, 'config.json');
  const config = Buffer.from('{\r\n  "disabled": ["eval", "file"]\r\n}\r\n');
  fs.writeFileSync(configPath, config);
  fs.writeFileSync(path.join(dest, 'plugin.gd'), '# old plugin');
  const preference = path.join(dir, '.gdli/evolution/config.json');
  fs.mkdirSync(path.dirname(preference), {recursive:true});
  fs.writeFileSync(preference, '{"maxAttempts":5}');
  const result = install(dir);
  assert.equal(result.ok, true);
  assert.equal(result.data.overwrote, true);
  assert.deepEqual(fs.readFileSync(configPath), config);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'plugin.gd')), fs.readFileSync(path.join(addon, 'plugin.gd')));
  assert.equal(fs.readFileSync(preference, 'utf8'), '{"maxAttempts":5}');
});

test('upgrade supplies the default config when the addon directory exists without one', (t) => {
  const { dir, dest } = project(t);
  fs.mkdirSync(dest, { recursive: true });
  assert.equal(install(dir).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'config.json')), fs.readFileSync(path.join(addon, 'config.json')));
});

test('one npm tarball and Godot ZIP ship the same optional plugin and vendored runtime', (t) => {
  const {dir} = project(t);
  const source = path.join(dir, 'source/addons');
  for (const name of ['godot_agent_cli', 'gdli_evolution']) {
    const from = path.join(path.dirname(addon), name);
    fs.cpSync(from, path.join(source, name), {recursive:true, filter: file => file !== path.join(from, 'dist')});
  }
  const core = path.join(source, 'godot_agent_cli');
  const env = {...process.env, npm_config_offline:'true', npm_config_fund:'false'};
  execFileSync(process.execPath, [path.join(core, 'scripts/package.mjs')], {cwd:core, env, windowsHide:true, stdio:'pipe'});
  const name = 'godot-agent-cli-' + require('../addons/godot_agent_cli/package.json').version;
  const archive = path.join(core, 'dist', name);
  const unpacked = path.join(dir, 'npm');
  fs.mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', path.basename(archive) + '.tgz', '-C', unpacked.split(path.sep).join('/')],
    {cwd:path.dirname(archive), windowsHide:true});
  const pkg = path.join(unpacked, 'package');
  const bins = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'))).bin;
  const game = path.join(dir, 'game');
  fs.mkdirSync(game);
  fs.writeFileSync(path.join(game, 'project.godot'), 'config_version=5\n');
  execFileSync(process.execPath, [path.join(pkg, bins.gdli), 'install', '.'], {cwd:game, windowsHide:true});
  const state = execFileSync(process.execPath, [path.join(pkg, bins['gdli-evolve']), 'status'], {cwd:game, encoding:'utf8', windowsHide:true});
  assert.equal(JSON.parse(state).lastRun, null);
  assert.equal(fs.existsSync(path.join(game, 'addons/godot_agent_cli/dist')), false);
  const zip = fs.readFileSync(archive + '.zip');
  for (const relative of ['plugin.cfg','worker.js','cli.js','listener.js','vendor/quickjs.js','vendor/LICENSE-quickjs','vendor/LICENSE-quickjs-emscripten']) {
    const installed = path.join(game, 'addons/gdli_evolution', relative);
    assert.deepEqual(fs.readFileSync(installed), fs.readFileSync(path.join(source, 'gdli_evolution', relative)));
    // ZIP filenames are stored verbatim in the central directory.
    assert.ok(zip.includes(Buffer.from('addons/gdli_evolution/' + relative)), relative);
  }
  assert.ok(zip.includes(Buffer.from('addons/godot_agent_cli/plugin.cfg')));
  for (const relative of ['trace-sessions.js', 'trace-context.js']) {
    const file = 'addons/godot_agent_cli/cli/src/' + relative;
    assert.deepEqual(fs.readFileSync(path.join(game, file)), fs.readFileSync(path.join(source, 'godot_agent_cli/cli/src', relative)));
    assert.ok(zip.includes(Buffer.from(file)), file);
  }
  for (const relative of ['process.mjs', 'metrics.mjs', 'agent-job.ps1']) {
    const file = 'addons/godot_agent_cli/cli/benchmark/' + relative;
    assert.deepEqual(fs.readFileSync(path.join(game, file)), fs.readFileSync(path.join(source, 'godot_agent_cli/cli/benchmark', relative)));
    assert.ok(zip.includes(Buffer.from(file)), file);
  }
  const cases = execFileSync(process.execPath, [path.join(game, 'addons/godot_agent_cli', bins.gdli), 'benchmark', 'cases', '--json'],
    { cwd:game, encoding:'utf8', windowsHide:true });
  const caseStatus = JSON.parse(cases);
  assert.equal(caseStatus.ok, true);
  assert.deepEqual(caseStatus.data.cases, []);
  assert.ok(!zip.includes(Buffer.from('addons/godot_agent_cli/dist/gdli_evolution/')));
  const installedCli = path.join(game, 'addons/gdli_evolution/cli.js');
  fs.writeFileSync(installedCli, "exports.main = async args => ({from:'project', args});\n");
  const updated = execFileSync(process.execPath, [path.join(pkg, bins['gdli-evolve']), 'new-command', '--new-flag', '--project', game],
    {cwd:dir, encoding:'utf8', windowsHide:true});
  assert.equal(JSON.parse(updated).from, 'project');
});
