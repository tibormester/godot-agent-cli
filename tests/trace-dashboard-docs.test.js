const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {createDashboardDocs} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-docs');
const {commandCategory} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-catalog');
const {discover} = require('../addons/godot_agent_cli/cli/src/discovery');
const builtin = require('../addons/godot_agent_cli/cli/docs/builtin-verbs.json');
const {godot, skip} = require('./godot');

const addon = path.resolve(__dirname, '../addons/godot_agent_cli');

test('documentation serves packaged guides and built-in command examples before Godot starts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-console-docs-'));
  const docs = createDashboardDocs(root);
  t.after(async () => { await docs.close(); fs.rmSync(root, {recursive:true, force:true}); });
  assert.deepEqual(docs.documents.map(doc => doc.id), ['quickstart', 'cli', 'plugins', 'tracing', 'evolution', 'evolution-reference', 'skills']);
  assert.match(docs.document('quickstart').html, /href="\/docs\?doc=cli#run-parallel-sessions"/);
  assert.match(docs.document('quickstart').html, /href="\/docs\?doc=skills"/);
  assert.match(docs.document('quickstart').html, /href="\/docs\?doc=evolution"/);
  assert.match(docs.document('evolution').html, /href="\/docs\?doc=evolution-reference"/);
  assert.match(docs.document('evolution').html, /href="\/docs\?doc=tracing"/);
  assert.match(docs.document('evolution-reference').html, /href="\/docs\?doc=evolution"/);
  assert.match(docs.document('tracing').html, /href="\/docs\?doc=evolution"/);
  assert.match(docs.document('cli').html, /href="\/docs\?doc=evolution"/);
  assert.match(docs.document('plugins').html, /<th>Field<\/th>/);
  assert.match(docs.document('skills').html, /href="\/docs\?doc=gdli-develop-debug"/);
  assert.equal(docs.document('../unpackaged.md'), null);
  const {groups, customAvailable} = await docs.catalog();
  assert.equal(customAvailable, false);
  assert.equal(groups.flatMap(group => group.commands).find(command => command.name === 'scene tree').example, 'gdli scene tree');
  assert.equal(groups.flatMap(group => group.commands).find(command => command.name === 'node set').needsArguments, true);
  assert.match(groups.flatMap(group => group.commands).find(command => command.name === 'traces correct').help, /\[--note <note>\]/);
  assert.equal(commandCategory('click'), 'input');
  assert.equal(commandCategory('scene tree', 'project'), 'project');
});

test('Evolution guides resolve from the npm payload before installing into a project', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-npm-guides-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const source = path.join(root, 'cli/src');
  const evolution = path.join(root, 'dist/gdli_evolution');
  fs.mkdirSync(source, {recursive:true});
  fs.mkdirSync(evolution, {recursive:true});
  for (const file of ['trace-dashboard-guides.js', 'install.js']) {
    fs.copyFileSync(path.join(addon, 'cli/src', file), path.join(source, file));
  }
  for (const file of ['README.md', 'REFERENCE.md', 'plugin.cfg']) {
    fs.copyFileSync(path.join(addon, '../gdli_evolution', file), path.join(evolution, file));
  }
  const guides = require(path.join(source, 'trace-dashboard-guides')).packagedGuides();
  assert.match(guides.document('evolution').html, /href="\/docs\?doc=evolution-reference"/);
  assert.match(guides.document('evolution').html, /href="\/docs\?doc=tracing"/);
  assert.match(guides.document('evolution-reference').html, /href="\/docs\?doc=evolution"/);
});

test('the reference uses the same registry offline and in a running GDLI session', {skip, timeout:90000}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-console-game-'));
  const installed = path.join(root, 'addons/godot_agent_cli');
  const docs = createDashboardDocs(root);
  t.after(async () => {
    await docs.close();
    fs.rmSync(root, {recursive:true, force:true, maxRetries:10, retryDelay:100});
  });
  fs.cpSync(addon, installed, {recursive:true, filter:src => src !== path.join(addon, 'dist')});
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n[application]\nrun/main_scene="res://main.tscn"\n');
  fs.writeFileSync(path.join(root, 'main.tscn'), '[gd_scene format=3]\n[node name="Main" type="Node"]\n');
  const source = ['extends RefCounted', 'func register_into(server) -> void:',
    '\tserver.registry.register("fixture", "fixture count", _count, {"help": "Show fixture count", "args": [], "dashboard_hues": [260, 165]})',
    'func _count(_params: Dictionary) -> Dictionary:', '\treturn {"count": 42}', ''].join('\n');
  fs.mkdirSync(path.join(root, 'addons/fixture'));
  fs.writeFileSync(path.join(root, 'addons/fixture/gdli_module.gd'), source);
  const generated = spawnSync(godot, ['--headless', '--path', root, '--script', 'res://addons/godot_agent_cli/tools/describe_verbs.gd'],
    {encoding:'utf8', timeout:20000, windowsHide:true});
  assert.equal(generated.status, 0, generated.stderr || generated.error);
  const marker = 'GDLI_BUILTIN_VERBS:';
  const line = generated.stdout.split(/\r?\n/).find(item => item.startsWith(marker));
  assert.ok(line, generated.stdout);
  assert.deepEqual(JSON.parse(line.slice(marker.length)), builtin);
  fs.appendFileSync(path.join(root, 'project.godot'), '[autoload]\nGodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"\n');
  assert.equal(await discover(root, 'game', docs.session), null);
  const offline = await docs.catalog();
  assert.equal(offline.customAvailable, true);
  assert.equal(offline.groups.find(group => group.id === 'project:fixture').commands[0].example, 'gdli fixture count');
  const {palette} = await docs.burstCommands();
  assert.equal(palette.get('fixture'), 260);
  assert.equal(palette.get('fixture count'), 165);
  assert.equal(await discover(root, 'game', docs.session), null);
  const cli = path.join(installed, 'cli/bin/gdli.js');
  const run = args => spawnSync(process.execPath, [cli, ...args], {cwd:root, encoding:'utf8', windowsHide:true,
    env:{...process.env, GODOT_BIN:godot, GDLI_SESSION:docs.session}});
  const started = run(['launch', '--headless']);
  assert.equal(started.status, 0, started.stderr || started.stdout);
  assert.ok(await discover(root, 'game', docs.session));
  const {groups, customAvailable} = await docs.catalog();
  assert.equal(customAvailable, true);
  const custom = groups.find(group => group.id === 'project:fixture');
  assert.equal(custom.commands[0].example, 'gdli fixture count');
  const cliWait = run(['wait', '--game', '--until', 'root.get_child_count() == 0', '--within', '1', '--json']);
  assert.equal(cliWait.status, 0, cliWait.stderr || cliWait.stdout);
  assert.equal(JSON.parse(cliWait.stdout).data.met, true);
  const result = run(['fixture', 'count']);
  assert.deepEqual(JSON.parse(result.stdout), {count:42});
  for (const argv of [['node','get','.'], ['class','info','Node'], ['eval','root.get_child_count()']]) {
    const result = run(argv);
    assert.equal(result.status, 0, argv.join(' ') + '\n' + result.stderr);
  }
  await docs.close();
  assert.equal(await discover(root, 'game', docs.session), null);
});
