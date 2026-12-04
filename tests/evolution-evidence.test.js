const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createShell} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-shell');
const {projectRevision, evolutionEnabled} = require('../addons/godot_agent_cli/cli/src/trace-revision');
const {readEvents} = require('../addons/godot_agent_cli/cli/src/trace-store');
const {godot, skip} = require('./godot');
const {preserve} = require('../addons/gdli_evolution/experiments');
const archive = require('../addons/godot_agent_cli/cli/src/trace-archive');
const {saveMetadata} = require('../addons/godot_agent_cli/cli/src/trace-metadata');
const {randomUUID} = require('node:crypto');

const core = 'addons/godot_agent_cli';
const moduleFile = 'addons/gdli_evolution/gdli_module.gd';
const cli = require.resolve('../' + core + '/cli/bin/gdli');
function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-evidence-version-'));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:10}));
  return root;
}

function command(root, args, options = {}) {
  const result = spawnSync(process.execPath, [options.cli || cli, ...args, '--json'], {
    cwd:root, windowsHide:true, encoding:'utf8', timeout:50000,
    env:{...process.env, GDLI_TRACE:'1', GDLI_TRACE_SOURCE:'development', GDLI_TRACE_REVIEW:'0', GDLI_HARNESS:'human',
      GDLI_SESSION:'evidence-test', GODOT_BIN:godot, ...options.env},
  });
  assert.equal(result.status, options.exit || 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}
function trace(root, ...args) { return command(root, ['traces', ...args]).data; }

test('live development reports, trends and packet intake use the same ordinary calls', t => {
  const root = project(t);
  command(root, ['status']);
  command(root, ['inspect', '--port', 'wrong'], {exit:1, env:{GDLI_TRACE_REVIEW:'1'}});
  const ordinary = trace(root, 'report', '--trends');
  assert.deepEqual(ordinary.summary.outcomes, {ok:1});
  assert.equal(ordinary.trends[0].errorRate, 0);
  const marked = trace(root, 'report', '--trends', '--include-review');
  assert.equal(marked.trends[0].errorRate, 0.5);
  assert.equal(trace(root, 'report', '--source', 'all').summary.calls, 2);
  assert.deepEqual(trace(root, 'prepare').report.summary.outcomes, {ok:1});
});

test('the dashboard console preserves its parent review and experiment labels', async t => {
  const root = project(t);
  const shell = createShell(root, 'audit-shell');
  t.after(() => shell.close());
  const flags = {GDLI_TRACE_REVIEW:'1', GDLI_TRACE_SOURCE:'experiment', GDLI_TRACE:'1'};
  const original = Object.fromEntries(Object.keys(flags).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, flags);
    shell.write('gdli --help');
  } finally {
    for (const [key, prior] of Object.entries(original)) {
      if (prior === undefined) delete process.env[key]; else process.env[key] = prior;
    }
  }
  const until = Date.now() + 10000;
  let event;
  while (Date.now() < until && !event) {
    await delay(50);
    event = readEvents(root).find(e => e.outcome === 'ok');
  }
  assert.ok(event);
  assert.equal(event.source, 'experiment');
  assert.equal(event.reviewActivity, true);
  assert.equal(trace(root, 'due').newCalls, 0);
  await shell.close();
});

test('a repeated import catches calls missing from the open frozen experiment', t => {
  const root = project(t), worktree = project(t);
  const observe = () => command(worktree, ['status'], {env:{GDLI_TRACE_SOURCE:'experiment'}});
  const args = ['traces','prepare','--source','experiment','--from',worktree];
  observe();
  const first = command(root, args).data;
  assert.equal(command(root, args).data.packetId, first.packetId);
  observe();
  const blocked = command(root, args, {exit:1});
  assert.match(blocked.error.message, /1 additional or updated experiment calls/);
  trace(root, 'finish', first.packetId);
  const next = command(root, args).data;
  assert.notEqual(next.packetId, first.packetId);
  assert.equal(next.report.summary.calls, 1);
});

test('worker experiment snapshots survive interruption, timeout and an unrelated open manual packet', t => {
  const root = project(t), worktree = project(t), manual = project(t);
  const key = 'F-example-3-check';
  command(manual, ['status'], {env:{GDLI_TRACE_SOURCE:'experiment'}});
  const open = trace(root, 'prepare','--source','experiment','--from',manual);
  assert.equal(preserve(root, worktree, key), null);
  const day = path.join(worktree, '.gdli', 'traces', 'events', '2020-02-03');
  const bucket = path.join(day, 'experiment', '10');
  fs.mkdirSync(bucket, {recursive:true});
  function sample(second, model) {
    const id = randomUUID(), file = path.join(bucket, id + '.json');
    const item = {id,at:'2020-02-03T10:00:0' + second + '.000Z',durationMs:1,threadId:'reviewer',source:'experiment',
      reviewActivity:true,verb:'inspect',target:'game',outcome:'ok',command:'gdli inspect --ui',
      metadataRef:saveMetadata(day,{model})};
    fs.writeFileSync(file, JSON.stringify(item));
    return file;
  }
  const firstFile = sample(1,'first');
  sample(2,'second');
  const first = preserve(root, worktree, key);
  assert.equal(first.burstIds.length, 1);
  assert.equal(archive.isFinished(root, {id:first.packetId}), true);
  assert.equal(archive.isFinished(root, {id:open.packetId}), false);
  let saved = archive.packetById(root, first.packetId);
  assert.equal(saved.events.length, 2);
  assert.ok(saved.events.every(e => e.command === 'gdli inspect --ui'));
  assert.deepEqual(saved.bursts[0].metadata.map(m => m.model), ['first','second']);
  assert.equal(trace(root,'report','--packet',first.packetId).summary.calls, 2);
  const journal = path.join(root,'.gdli','evolution','jobs',key,'experiment.json');
  fs.unlinkSync(journal); // Worker stopped after archive publication.
  assert.deepEqual(preserve(root, worktree, key), first);
  fs.unlinkSync(firstFile); // Older worktree evidence has since expired.
  assert.deepEqual(preserve(root, worktree, key), first);
  sample(3,'third');
  const later = preserve(root, worktree, key);
  assert.notEqual(later.packetId, first.packetId);
  saved = archive.packetById(root, later.packetId);
  assert.equal(saved.events.length, 3);
  assert.deepEqual(saved.bursts[0].metadata.map(m => m.model), ['first','second','third']);
  assert.equal(archive.isFinished(root, {id:open.packetId}), false);
  fs.unlinkSync(path.join(day,'metadata',saveMetadata(day,{model:'third'}) + '.json'));
  assert.throws(() => preserve(root, worktree, key), /Unreadable experiment calls or metadata/);
});

test('shipping both add-ons leaves revision capture off until the project enables Evolution', t => {
  const root = project(t);
  const plugin = '"res://addons/gdli_evolution/plugin.cfg"';
  fs.mkdirSync(path.dirname(path.join(root, moduleFile)), {recursive:true});
  fs.writeFileSync(path.join(root, moduleFile), '');
  const setting = path.join(root, 'project.godot');
  fs.writeFileSync(setting, '[other]\nenabled=PackedStringArray(' + plugin + ')\n[editor_plugins]\n' +
    '; enabled=PackedStringArray(' + plugin + ')\nenabled=PackedStringArray("res://addons/godot_agent_cli/plugin.cfg")\n');
  assert.equal(evolutionEnabled(root), false);
  assert.equal(projectRevision(root), undefined);
  fs.writeFileSync(setting, '[editor_plugins]\nenabled=PackedStringArray("res://addons/godot_agent_cli/plugin.cfg",\n' + plugin + ')\n');
  assert.equal(evolutionEnabled(root), true);
});

test('only clean project and executing Godot revisions count, including after a live checkout change', {skip}, t => {
  const root = project(t);
  fs.cpSync(path.resolve(__dirname, '..', core), path.join(root, core), {recursive:true});
  fs.mkdirSync(path.dirname(path.join(root, moduleFile)), {recursive:true});
  fs.copyFileSync(path.resolve(__dirname, '..', moduleFile), path.join(root, moduleFile));
  fs.copyFileSync(path.resolve(__dirname, '../addons/gdli_evolution/plugin.cfg'), path.join(root, 'addons/gdli_evolution/plugin.cfg'));
  fs.writeFileSync(path.join(root, 'addons/gdli_evolution/plugin.gd'), '@tool\nextends EditorPlugin\n');
  fs.writeFileSync(path.join(root, 'project.godot'), [
    'config_version=5', '[application]', 'run/main_scene="res://main.tscn"',
    '[autoload]', 'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"',
    '[editor_plugins]', 'enabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")',
  ].join('\n'));
  fs.writeFileSync(path.join(root,'main.tscn'),'[gd_scene format=3]\n[node name="Test" type="Node"]\n');
  const run = (exe,args) => {
    const r = spawnSync(exe,args,{cwd:root,encoding:'utf8',timeout:30000,windowsHide:true});
    assert.equal(r.status,0,r.stderr + r.stdout);
    return r.stdout.trim();
  };
  run(godot, ['--headless','--path',root,'--import']);
  const git = (...args) => run('git', args);
  git('init','--quiet');
  git('config','user.name','Evidence fixture');
  git('config','user.email','gdli@example.invalid');
  fs.writeFileSync(path.join(root,'.gitignore'), '.gdli/\n.godot/\n');
  git('add','.');
  git('commit','-qm','initial project');
  const base = git('rev-parse','HEAD');
  assert.equal(projectRevision(root), base);
  const runCli = (...args) => command(root, args, {cli:path.join(root,core,'cli/bin/gdli.js')});
  runCli('launch','--headless','--game');
  try {
    runCli('inspect','--game');
    function latest() { return readEvents(root).filter(e => e.verb === 'inspect').at(-1); }
    assert.equal(latest().projectRevision, base);
    const p = trace(root,'prepare');
    const burst = p.report.bursts.find(b => 'inspect' in b.verbs);
    const frozen = trace(root,'show', burst.id, '--packet',p.packetId);
    assert.equal(frozen.bursts[0].events.find(e => e.verb === 'inspect').projectRevision, base);
    fs.writeFileSync(path.join(root, 'change.gd'), 'extends RefCounted\n');
    assert.equal(projectRevision(root), undefined);
    runCli('inspect','--game');
    assert.equal(latest().projectRevision, undefined);
    git('add','change.gd');
    git('commit','-qm','next project revision');
    const next = git('rev-parse','HEAD');
    assert.equal(projectRevision(root), next);
    runCli('inspect','--game');
    assert.equal(latest().projectRevision, undefined);
    runCli('kill','--game');
    runCli('launch','--headless','--game');
    runCli('inspect','--game');
    assert.equal(latest().projectRevision, next);
  } finally { runCli('kill','--game'); }
});
