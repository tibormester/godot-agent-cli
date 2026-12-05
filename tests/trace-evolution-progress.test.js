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
  for(const route of ['', 'evolution', 'reviews', 'reviews?tab=findings','reviews?tab=packets', 'packet?id='+packet.id, 'finding?id='+id]) {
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
    if(route==='reviews?tab=packets') assert.ok(fragments['packet-badge:'+packet.id].includes('Evidence reviewed'));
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
  const packets=await (await fetch(dashboard.url+'reviews?tab=packets',{headers})).json();
  assert.ok(packets.fragments['review-list:packets'].includes('/packet?id='+packet.id));
});

test('finding decisions expose recorded reasons, frozen experiments and history without changing lifecycle state', async t => {
  const p=fixture(t), {packet,id,state}=openFinding(p.root);
  const experiment=review.prepare(p.root, [{id:randomUUID(),at:new Date().toISOString(),durationMs:1,
    source:'experiment',harness:'human',verb:'inspect',target:'game',outcome:'error'}], {source:'experiment'});
  const note='Promising patch; frozen replay blocked by <sandbox>. Requires host validation.';
  const deferred=lifecycle.apply(p.root,id,state.revision,{kind:'decision',disposition:'defer',note,
    experiment:{packetId:experiment.id,burstIds:[experiment.bursts[0].id]}});
  const before=snapshot(path.join(p.root,'.gdli/evolution'));
  const dashboard=await startDashboard(p.root,{port:0});
  t.after(dashboard.close);
  const headers={'X-GDLI-Evolution-Status':'1'};
  const read=async route => (await (await fetch(dashboard.url+route,{headers})).json()).fragments;
  const compact=Object.values(await read('evolution')).join('');
  assert.ok(compact.includes('/finding?id='+id+'#evolution-decision'));
  assert.match(compact,/Why deferred\?/);
  assert.doesNotMatch(compact,/frozen replay blocked/);
  for (const route of ['finding?id='+id]) {
    const fragments=await read(route), html=Object.values(fragments).join('');
    assert.match(html,/Recorded decision · Deferred/);
    assert.match(html,/frozen replay blocked by &lt;sandbox&gt;/);
    assert.doesNotMatch(html,/<sandbox>/);
    assert.ok(html.includes('/packet?id='+experiment.id));
    assert.ok(html.includes('/burst?packet='+experiment.id+'&amp;id='+experiment.bursts[0].id));
    assert.match(html,/202\d-\d\d-\d\d/);
    assert.doesNotMatch(html,/data-evolution-action/);
  }
  for (const route of ['reviews?tab=findings','packet?id='+packet.id]) {
    const html=Object.values(await read(route)).join('');
    assert.ok(html.includes('/finding?id='+id+'#evolution-decision'));
    assert.match(html,/Why deferred\?/);
  }
  assert.deepEqual(snapshot(path.join(p.root,'.gdli/evolution')),before);
  lifecycle.apply(p.root,id,deferred.revision,{kind:'reopen',note:'Revisit using a working Godot environment.'});
  const html=(await read('finding?id='+id))['finding-detail:'+id];
  assert.doesNotMatch(html,/Recorded decision · Deferred|Why deferred\?/);
  assert.match(html,/Evolution decision history · 2/);
  assert.match(html,/Reopened/);
  assert.match(html,/Revisit using a working Godot environment/);
  assert.match(html,/frozen replay blocked by &lt;sandbox&gt;/);
});

test('rejection and merge explanations link to their finding and merge target', t => {
  const p=fixture(t), first=openFinding(p.root), target=openFinding(p.root);
  lifecycle.apply(p.root,first.id,first.state.revision,{kind:'decision',disposition:'merge',
    mergeInto:target.id,note:'The second finding covers the same issue.'});
  lifecycle.apply(p.root,target.id,target.state.revision,{kind:'decision',disposition:'reject',
    note:'The cited evidence does not reproduce this claim.'});
  const progress=createProgress(p.root,evolution.readEvolution(p.root));
  assert.match(progress.findingStatus(first.id),/Why merged\?/);
  assert.match(progress.findingStatus(target.id),/Why rejected\?/);
  assert.ok(progress.findingDetail(first.id).includes('/finding?id='+target.id));
  assert.match(progress.findingDetail(target.id),/The cited evidence does not reproduce this claim/);
});

test('dashboard allowance editing requires same-origin authorization, preserves other settings and rejects stale saves', async t => {
  const p=fixture(t), config={execution:{sandbox:'danger-full-access'},delivery:{mode:'review'},minBursts:31};
  p.write('config.json',config);
  const beforeUsage=require('../addons/gdli_evolution/budgets').usage(p.root);
  const dashboard=await startDashboard(p.root,{port:0});
  t.after(dashboard.close);
  const html=await (await fetch(dashboard.url+'evolution')).text();
  assert.match(html,/data-evolution-limits/);
  const revision=html.match(/data-evolution-limits data-revision="([a-f0-9]{64})"/)[1];
  const token=html.match(/data-token="([a-f0-9]{64})"/)[1];
  const headers={'Content-Type':'application/json',Origin:new URL(dashboard.url).origin,'X-GDLI-Console':token};
  const limits={maxJobsPerDay:null,maxRuntimeMsPerDay:null,evaluatorTimeoutMs:null,maxOperationalFailures:null};
  const send=(data,extra={})=>fetch(dashboard.url+'evolution/limits',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)});
  assert.equal((await fetch(dashboard.url+'evolution/limits')).status,405);
  assert.equal((await send({revision,limits},{'X-GDLI-Console':'bad'})).status,403);
  assert.equal((await send({revision,limits},{Origin:'https://evil.test'})).status,403);
  assert.equal((await send({revision,limits:{...limits,maxJobsPerDay:'unlimited'}})).status,400);
  assert.equal((await send({revision,limits,execution:{sandbox:'read-only'}})).status,400);
  const saved=await send({revision,limits});
  assert.equal(saved.status,200);
  const updated=await saved.json();
  assert.notEqual(updated.revision,revision);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(p.root,'.gdli/evolution/config.json'),'utf8')),{...config,limits});
  assert.equal((await send({revision,limits})).status,409);
  assert.deepEqual(require('../addons/gdli_evolution/budgets').usage(p.root),beforeUsage);
  const refreshed=await (await fetch(dashboard.url+'evolution',{headers:{'X-GDLI-Evolution-Status':'1'}})).json();
  assert.match(refreshed.fragments.details,/Unlimited invocations/);
  assert.doesNotMatch(JSON.stringify(refreshed.fragments),/data-evolution-limits|data-token/);
});
