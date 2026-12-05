const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {godot, skip} = require('./godot');

test('an opted-in editor catches up an idle session and excludes imports, experiment, and review sessions', {skip}, async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-editor-wake-'));
  t.after(async () => {
    await require('../addons/gdli_evolution/listener').stop(project);
    fs.rmSync(project, {recursive:true, force:true, maxRetries:5, retryDelay:100});
  });
  for (const addon of ['godot_agent_cli', 'gdli_evolution']) {
    const src = path.resolve(__dirname, '../addons', addon);
    fs.cpSync(src, path.join(project, 'addons', addon), {recursive:true, filter:file => file !== path.join(src, 'dist')});
  }
  fs.writeFileSync(path.join(project, 'project.godot'), [
    'config_version=5', '[application]', 'config/name="Evolution wake fixture"',
    '[editor_plugins]', 'enabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")', '',
  ].join('\n'));
  const local = path.join(project, '.gdli/evolution');
  fs.mkdirSync(local, {recursive:true});
  fs.writeFileSync(path.join(project, '.gdli/.gdignore'), '');
  const runner = path.join(local, 'evaluator.cjs');
  fs.writeFileSync(runner, `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    assert.equal(input.stage, 'investigate');
    assert.equal(process.env.GDLI_TRACE_REVIEW, '1');
    assert.equal(input.packet.summary.calls, 1);
    console.log(JSON.stringify({findings:[]}));
  `);
  fs.writeFileSync(path.join(local, 'config.json'), JSON.stringify({
    runner:{command:process.execPath, args:[runner]}, minBursts:1, minThreads:1,
  }));
  const at = new Date(Date.now() - 3600_000 - 5000).toISOString();
  const dir = path.join(project, '.gdli/traces/events', at.slice(0, 10), 'development', at.slice(11, 13));
  fs.mkdirSync(dir, {recursive:true});
  const id = randomUUID();
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({id,at,verb:'inspect',source:'development',
    target:'game',outcome:'error',durationMs:1,stage:'dispatch',code:'bad_params',threadId:'fixture'}));
  const last = path.join(local, 'last-run.json');
  const editor = (args, env = {}) => {
    const result = spawnSync(godot, ['--headless','--path',project,...args], {cwd:project, encoding:'utf8',
      windowsHide:true, timeout:30000, env:{...process.env, GDLI_EVOLUTION_NODE:process.execPath,
        GDLI_EVOLUTION_HEADLESS:'0', GDLI_TRACE_SOURCE:'development', GDLI_TRACE_REVIEW:'0', ...env}});
    const output = result.stderr + '\n' + result.stdout;
    assert.equal(result.status, 0, result.error?.message || output);
    assert.doesNotMatch(output, /SCRIPT ERROR|Parse Error/i);
    return output;
  };
  editor(['--import']);
  editor(['--editor','--quit-after','15'], {GDLI_EVOLUTION_HEADLESS:'1', GDLI_TRACE_REVIEW:'1'});
  editor(['--editor','--quit-after','15'], {GDLI_EVOLUTION_HEADLESS:'1', GDLI_TRACE_SOURCE:'experiment'});
  await delay(350);
  assert.equal(fs.existsSync(last), false);
  const output = editor(['--editor','--quit-after','150'], {GDLI_EVOLUTION_HEADLESS:'1'});
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(last) && Date.now() < deadline) await delay(50);
  assert.ok(fs.existsSync(last), 'The enabled editor plugin should start a worker.\n' + output);
  const receipt = JSON.parse(fs.readFileSync(last, 'utf8'));
  assert.ok(['investigate','idle'].includes(receipt.job), JSON.stringify(receipt));
  const packets = fs.readdirSync(path.join(project,'.gdli/traces/reviews/packets/development'));
  assert.equal(packets.filter(file => file.endsWith('.json')).length, 1);
});
