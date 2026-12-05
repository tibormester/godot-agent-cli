const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {readProgress, summary, stages} = require('../addons/godot_agent_cli/cli/src/trace-evolution-progress');
const evolution = require('../addons/godot_agent_cli/cli/src/trace-dashboard-evolution');
const {createProgress} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-progress');
const {startDashboard} = require('../addons/godot_agent_cli/cli/src/trace-dashboard');
const review = require('../addons/godot_agent_cli/cli/src/trace-review');
const lifecycle = require('../addons/gdli_evolution/lifecycle');
const {writeJSON} = require('../addons/gdli_evolution/runtime-state');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-progress-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:5}));
  fs.mkdirSync(path.join(root, 'addons/gdli_evolution'), {recursive:true});
  fs.writeFileSync(path.join(root, 'addons/gdli_evolution/gdli_module.gd'), 'extends RefCounted');
  for (const name of ['lifecycle','scheduler','budgets']) {
    fs.writeFileSync(path.join(root, 'addons/gdli_evolution', name + '.js'),
      'module.exports = require(' + JSON.stringify(require.resolve('../addons/gdli_evolution/' + name)) + ');');
  }
  fs.writeFileSync(path.join(root, 'project.godot'), '[editor_plugins]\nenabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")\n');
  const write = (file, value) => writeJSON(path.join(root, '.gdli/evolution', file), value);
  const receipt = extra => {
    const name = 'running/' + randomUUID() + '.json';
    write(name, {owner:process.pid,pid:process.pid,generation:0,stage:'investigate',at:new Date().toISOString(),...extra});
    return name;
  };
  const listener = () => write('listener.json', {pid:process.pid,startedAt:new Date().toISOString()});
  return {root, write, receipt, listener};
}
function openFinding(root) {
  const packet = review.prepare(root, [{id:randomUUID(),at:new Date().toISOString(),durationMs:1,
    source:'development',harness:'human',verb:'inspect',target:'game',outcome:'error'}]);
  const {id} = review.record(root, {packetId:packet.id,burstIds:[packet.bursts[0].id],claim:'Make <inspect> clear'});
  review.finish(root, packet.id);
  return {packet,id,state:lifecycle.open(root,id)};
}
function snapshot(dir) {
  return fs.readdirSync(dir, {withFileTypes:true}).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? snapshot(file) : [[file, fs.readFileSync(file,'utf8')]];
  }).sort((a,b) => a[0].localeCompare(b[0]));
}

test('summary distinguishes disabled, paused, stopped, quiet-time and overdue workers', t => {
  const p = fixture(t);
  assert.equal(summary(readProgress(p.root)).code, 'listener-stopped');
  assert.equal(summary(readProgress(p.root), false).code, 'not-installed');
  p.write('control.json', {generation:0,paused:true});
  assert.equal(summary(readProgress(p.root)).code, 'paused');
  p.write('control.json', {generation:0,paused:false});
  p.listener();
  p.write('activity.json', {id:randomUUID(),phase:'finish',at:Date.now()});
  assert.equal(summary(readProgress(p.root)).code, 'waiting-for-quiet');
  p.write('activity.json', {id:randomUUID(),phase:'finish',at:Date.now()-7200_000});
  assert.equal(summary(readProgress(p.root)).label, 'Evaluation overdue');
  fs.writeFileSync(path.join(p.root,'project.godot'), 'config_version=5');
  assert.equal(summary(readProgress(p.root)).code, 'disabled');
});

test('every evaluator stage exposes its bound finding and packet without reading transcripts', t => {
  const p = fixture(t), id = 'F-' + randomUUID(), packetId = 'E-' + randomUUID();
  for (const [stage,label] of Object.entries(stages)) {
    const name = p.receipt({stage,findingId:id,packetId});
    const progress = readProgress(p.root, [{id,packetId,claim:'An issue',status:'open',cycle:1,attempts:[]}]);
    assert.equal(summary(progress).label,label);
    assert.equal(progress.findings[0].label,label);
    const view = {installed:true,findings:[],pending:[],warnings:[],progress};
    const html = createProgress(p.root,view).details();
    assert.ok(html.includes('/finding?id=' + id));
    assert.ok(html.includes('/packet?id=' + packetId));
    fs.rmSync(path.join(p.root,'.gdli/evolution',name));
  }
});

test('stale and revoked receipts never look like active evaluations and dashboard reads preserve records', t => {
  const p = fixture(t);
  const dead = p.receipt({owner:2147483647,pid:2147483647});
  const revoked = p.receipt({generation:9});
  const before = snapshot(path.join(p.root,'.gdli/evolution'));
  const progress = readProgress(p.root);
  assert.equal(progress.active.length,0);
  assert.equal(progress.interrupted.length,2);
  assert.equal(summary(progress).code,'interrupted');
  assert.deepEqual(snapshot(path.join(p.root,'.gdli/evolution')),before);
  assert.ok(fs.existsSync(path.join(p.root,'.gdli/evolution',dead)));
  assert.ok(fs.existsSync(path.join(p.root,'.gdli/evolution',revoked)));
});

test('finding queue separates acceptance, proposal, checker, approval and monitoring waits', t => {
  const p = fixture(t), states = ['open','open','proposed','awaiting-approval','watching'].map((status,i) => ({
    id:'F-' + randomUUID(),status,cycle:1,claim:'Issue ' + i,attempts:[],progress:i===4 ? {samples:2,needed:3} : undefined}));
  p.write('acceptance/' + states[1].id + '/00000001.json', {hash:'already-frozen'});
  const view = readProgress(p.root,states);
  assert.deepEqual(view.findings.map(f=>f.label), ['Queued for acceptance checks','Queued for proposal',
    'Queued for independent review','Waiting for your approval','Waiting for development evidence']);
  const html = createProgress(p.root,{installed:true,pending:[],warnings:[],findings:states,progress:view}).findingDetail(states[4].id);
  assert.match(html,/2 samples; 3 more needed/);
});

test('retry delays and blocked jobs are associated with their own finding and escaped in HTML', t => {
  const p = fixture(t), id = 'F-' + randomUUID();
  p.listener();
  p.write('jobs/' + id + '-cycle-1-acceptance/retry.json', {failures:3,exhausted:true,reason:'<script>unavailable</script>'});
  const view = readProgress(p.root,[{id,status:'open',attempts:[]}]);
  assert.equal(view.findings[0].label,'Needs attention');
  assert.equal(summary(view).code,'blocked');
  const html=createProgress(p.root,{installed:true,pending:[],warnings:[],findings:[],progress:view}).details();
  assert.match(html,/&lt;script&gt;unavailable/);
  assert.doesNotMatch(html,/<script>/);
  p.write('jobs/' + id + '-cycle-1-acceptance/retry.json', {failures:1,after:Date.now()+60_000,reason:'Try later'});
  assert.equal(readProgress(p.root,[{id,status:'open',attempts:[]}]).findings[0].label,'Waiting to retry');
});

test('missing or malformed runtime records degrade to visible warnings while saved findings remain readable', t => {
  const p=fixture(t), {id}=openFinding(p.root);
  fs.writeFileSync(path.join(p.root,'.gdli/evolution/control.json'), '{');
  p.write('last-run.json', {job:'investigate',packetId:{invalid:true},findingId:{invalid:true},findings:['invalid']});
  const view=evolution.readEvolution(p.root);
  assert.equal(view.findings[0].id,id);
  assert.ok(view.progress.warnings.some(w=>w.startsWith('Control state:')));
  assert.ok(createProgress(p.root,view).details().includes('Control state:'));
  assert.equal(view.progress.lastRun.packetId,undefined);
});

test('live progress appears on overview, Evolution, packet and finding pages with read-only scoped refreshes', async t => {
  const p=fixture(t), {packet,id}=openFinding(p.root);
  p.listener();
  p.receipt({stage:'propose',findingId:id,packetId:packet.id});
  const before=snapshot(path.join(p.root,'.gdli/evolution'));
  const dashboard=await startDashboard(p.root,{port:0});
  t.after(dashboard.close);
  for(const route of ['', 'evolution', 'reviews', 'reviews?tab=findings', 'packet?id='+packet.id, 'finding?id='+id]) {
    const html=await (await fetch(dashboard.url+route)).text();
    assert.match(html,/data-evolution-live=/,route);
    assert.match(html,/Generating a proposal/,route);
    if(route==='evolution') assert.ok(html.includes('id="'+id+'"'), 'Finding links resolve to the queue entry');
    const response=await fetch(dashboard.url+route,{headers:{'X-GDLI-Evolution-Status':'1'}});
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/application\/json/);
    const {fragments}=await response.json();
    assert.ok(Object.keys(fragments).length>0,route);
    assert.doesNotMatch(JSON.stringify(fragments),/data-evolution-action|data-token=|"pid"|"owner"/);
    if(route==='') assert.ok(fragments.overview.includes('Generating a proposal'));
    if(route==='reviews') assert.ok(fragments['packet-badge:'+packet.id].includes('Evidence reviewed'));
  }
  const first=await (await fetch(dashboard.url,{headers:{'X-GDLI-Evolution-Status':'1'}})).json();
  fs.rmSync(path.join(p.root,'.gdli/evolution/running'),{recursive:true});
  const second=await (await fetch(dashboard.url,{headers:{'X-GDLI-Evolution-Status':'1'}})).json();
  assert.notEqual(second.fragments.overview,first.fragments.overview);
  // Only our deliberate receipt removal changed runtime state.
  assert.deepEqual(snapshot(path.join(p.root,'.gdli/evolution')),before.filter(([file])=>!file.includes(path.sep+'running'+path.sep)));
});

test('empty review lists keep a live region so newly generated evidence and findings can appear', async t => {
  const p=fixture(t), dashboard=await startDashboard(p.root,{port:0});
  t.after(dashboard.close);
  const headers={'X-GDLI-Evolution-Status':'1'};
  const first=await (await fetch(dashboard.url+'reviews?tab=findings',{headers})).json();
  assert.match(first.fragments['review-list:findings'],/No findings recorded/);
  const {packet,id}=openFinding(p.root);
  const next=await (await fetch(dashboard.url+'reviews?tab=findings',{headers})).json();
  assert.ok(next.fragments['review-list:findings'].includes('/finding?id='+id));
  const packets=await (await fetch(dashboard.url+'reviews',{headers})).json();
  assert.ok(packets.fragments['review-list:packets'].includes('/packet?id='+packet.id));
});
