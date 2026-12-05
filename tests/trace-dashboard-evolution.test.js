const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const evolution = require('../addons/godot_agent_cli/cli/src/trace-dashboard-evolution');
const {startDashboard} = require('../addons/godot_agent_cli/cli/src/trace-dashboard');

const base = 'a'.repeat(40), candidate = 'b'.repeat(40);
function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-evolution-dashboard-'));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5');
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:5, retryDelay:100}));
  return root;
}
function reader(root) {
  const dir = path.join(root, 'addons/gdli_evolution');
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, 'lifecycle.js'), 'module.exports = require(' + JSON.stringify(require.resolve('../addons/gdli_evolution/lifecycle')) + ');');
}
function history(root, id, entries) {
  const dir = path.join(root, '.gdli/evolution/findings', id);
  fs.mkdirSync(dir, {recursive:true});
  for (const [revision, entry] of entries.entries()) fs.writeFileSync(path.join(dir, String(revision).padStart(8,'0') + '.json'),
    JSON.stringify({...entry, schema:1, revision, at:new Date(1770000000000 + revision * 1000).toISOString()}));
}
function opening(id) {
  return {kind:'opened', id, claim:'Improve <inspect> usability', packetId:'E-' + randomUUID(), burstIds:[], maxAttempts:3, traceRevision:0, status:'open'};
}
function proposed(revision = candidate) {
  return {kind:'propose', baseRevision:base, candidateRevision:revision, note:'Clarify the output',
    prediction:{evaluator:'gdli-outcomes-v1', verb:'inspect', metric:'errorRate', minSamples:2, maxRate:0}, baseline:{samples:2, adverse:1, rate:0.5}};
}

test('commit links accept recognized HTTPS and SSH remotes and reject unsafe or unknown URLs', () => {
  for (const input of ['https://github.com/owner/project.git', 'git@github.com:owner/project.git', 'ssh://git@github.com/owner/project.git']) {
    assert.equal(evolution.remoteBase(input), 'https://github.com/owner/project/commit/');
  }
  assert.equal(evolution.remoteBase('git@gitlab.com:group/sub/repo.git'), 'https://gitlab.com/group/sub/repo/-/commit/');
  assert.equal(evolution.remoteBase('https://bitbucket.org/team/repo'), 'https://bitbucket.org/team/repo/commits/');
  for (const input of ['javascript:alert(1)', 'https://github.com.evil.test/a/b', 'https://user:secret@github.com/a/b',
    'https://github.com/a/b?token=secret', 'https://github.com/a/b#part', 'http://github.com/a/b',
    'https://github.com/a/%22bad', 'https://example.com/a/b', 'git@github.com:a/b\ncommand', '/local/repo']) {
    assert.equal(evolution.remoteBase(input), null, input);
  }
});

test('Evolution cards show exact approval bindings, safe text and all delivery outcomes without claiming causation', t => {
  const root = project(t), id = 'F-' + randomUUID();
  const statuses = ['watching', 'suspected-regression', 'drifted', 'target-met', 'satisfied', 'confirmed-regression'];
  const attempts = statuses.map((status, i) => ({number:i+1, status, baseRevision:base, candidateRevision:candidate,
    projectRevision:candidate, landedAt:new Date(1770000000000 + i * 1000).toISOString(),
    prediction:{metric:'errorRate'}, verifications:[], delivery:{files:[{path:'scenes/<script>.gd'}]}}));
  const pendingAttempt = {number:statuses.length + 1, baseRevision:base, candidateRevision:candidate, delivery:{mode:'approval',
    reasons:['Outside <scope>'], files:[{path:'scenes/game.gd'}]}};
  const state = {id, revision:7, claim:'Fix <unsafe text>', status:'awaiting-approval', attempts:[...attempts, pendingAttempt]};
  const view = {installed:true, warnings:[], findings:[state], pending:[{state, attempt:pendingAttempt}],
    changes:attempts.map(attempt => ({state, attempt}))};
  const html = evolution.evolutionPage(root, view).body;
  assert.match(html, /1 Evolution proposal needs approval/);
  assert.match(html, /data-revision="7"/);
  assert.ok(html.includes('data-candidate="' + candidate + '"'));
  assert.match(html, /Approve and deliver/);
  assert.match(html, /Reject candidate/);
  assert.match(html, /Outside &lt;scope&gt;/);
  assert.doesNotMatch(html, /Fix <unsafe text>/);
  assert.equal((html.match(/Delivered commit/g) || []).length, 6);
  for (const label of ['Awaiting evidence', 'Suspected regression', 'Revision drift', 'Target met', 'Prediction met', 'Confirmed regression']) assert.ok(html.includes(label));
  assert.match(html, /does not by itself prove/);
  assert.ok(html.includes('git show ' + candidate));
  assert.doesNotMatch(html, /href="https:/);
  assert.ok(html.includes('title="View the exact local candidate diff"><code>' + candidate + '</code></a>'));
});

test('approval summaries explain the finding, comparison, scope and local delivery with full recorded notes available', t => {
  const root=project(t), id='F-'+randomUUID(), packetId='E-'+randomUUID();
  const checks=['defect-a','defect-b','preserve'];
  const attempt={number:1,baseRevision:base,candidateRevision:candidate,branch:'refs/heads/main',verdict:'keep',
    note:'Use proper modifier ownership. Preserve the existing tap behavior. Additional implementation detail <unsafe>.',
    reviewNote:'Replayed all comparisons. A diagnostic warning remains <script>alert(1)</script>.',
    reviewExperiment:{packetId},
    acceptance:{hash:'c'.repeat(64),objective:'Make held modifiers behave correctly. Preserve ordinary taps. Full acceptance and historical limitations remain recorded.',checks:checks.map(id=>({id}))},
    evaluation:{baseRevision:base,candidateRevision:candidate,acceptanceHash:'c'.repeat(64),grounded:false,
      checks:checks.map((id,i)=>({id,baseline:{outcome:i<2?'fail':'pass',timedOut:false},candidate:{outcome:'pass',timedOut:false}}))},
    delivery:{files:[{path:'addons/godot_agent_cli/modules/input_mod.gd'}],reasons:['Needs human review']}};
  const state={id,revision:4,claim:'Held modifiers set <flags> without pressing keys. Gameplay cannot poll them. The original evidence has additional detail.',attempts:[attempt]};
  const render=()=>evolution.evolutionPage(root,{installed:true,warnings:[],findings:[state],pending:[{state,attempt}],changes:[]}).body;
  const html=render(), summary=html.match(/<dl class="evolution-approval-summary"[\s\S]*?<\/dl>/)[0];
  for(const label of ['The finding','What we determined','What will change','If you approve']) assert.ok(summary.includes(label));
  assert.match(summary,/Held modifiers set &lt;flags&gt;/);
  assert.match(summary,/3 of 3 candidate checks passed; 2 reproduced baseline failures were resolved/);
  assert.match(summary,/Reviewer-reported results; some evidence requires manual review/);
  assert.match(summary,/Make held modifiers behave correctly\. Preserve ordinary taps\./);
  assert.doesNotMatch(summary,/historical limitations/);
  assert.match(summary,/1 file in this candidate/);
  assert.match(summary,/input_mod\.gd/);
  assert.match(summary,/local delivery to <strong>main<\/strong>/);
  assert.match(summary,/Delivery waits if the checkout has local changes/);
  assert.ok(html.includes('data-candidate="'+candidate+'"'));
  assert.ok(html.includes('Review experiment evidence'));
  assert.ok(html.includes('/packet?id='+packetId));
  assert.match(html,/Full proposal and review notes/);
  assert.match(html,/diagnostic warning remains &lt;script&gt;/);
  assert.match(html,/Full acceptance and historical limitations remain recorded/);
  assert.doesNotMatch(html,/<script>alert/);
  attempt.evaluation.grounded=true;
  assert.match(render(),/Results verified against captured experiment calls/);
  attempt.evaluation.candidateRevision='d'.repeat(40);
  assert.match(render(),/No complete comparison is recorded for this exact candidate/);
  assert.doesNotMatch(render(),/3 of 3 candidate checks passed/);
});

test('approval summaries handle legacy records, malformed comparisons and timeouts without inventing successful validation', t => {
  const root=project(t), state={id:'F-'+randomUUID(),revision:1,claim:'Legacy finding',attempts:[]};
  const attempt={number:1,baseRevision:base,candidateRevision:candidate};
  const render=()=>evolution.evolutionPage(root,{installed:true,warnings:[],findings:[state],pending:[{state,attempt}],changes:[]}).body;
  assert.match(render(),/No change description was recorded/);
  assert.match(render(),/No independent verdict was recorded/);
  assert.match(render(),/File scope is unavailable/);
  attempt.acceptance={hash:'e'.repeat(64),checks:[{id:'one'}]};
  attempt.evaluation={baseRevision:base,candidateRevision:candidate,acceptanceHash:'e'.repeat(64),
    checks:[{id:'one',baseline:{outcome:'fail',timedOut:true},candidate:{outcome:'pass',timedOut:true}}]};
  assert.match(render(),/0 of 1 candidate checks passed/);
  assert.doesNotMatch(render(),/failure was resolved/);
  attempt.evaluation.checks=[null];
  assert.match(render(),/No complete comparison is recorded/);
});

test('dashboard remains usable without Evolution, rejects cross-origin approvals and serves its review assets', async t => {
  const root = project(t);
  const {url, close} = await startDashboard(root, {port:0});
  t.after(close);
  const response = await fetch(url + 'evolution');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Evolution is not installed/);
  assert.match(html, /href="\/evolution" aria-current="page"/);
  assert.equal((await fetch(url + 'assets/dashboard-evolution.js')).status, 200);
  const token = html.match(/data-token="([a-f0-9]{64})"/)[1];
  const origin = new URL(url).origin;
  const body = {action:'approve', id:'F-' + randomUUID(), revision:2, candidate, note:'Reviewed'};
  const send = (headers, data = body, suffix = '') => fetch(url + 'evolution/action' + suffix, {method:'POST',
    headers:{'Content-Type':'application/json', ...headers}, body:JSON.stringify(data)});
  const headers = {Origin:origin, 'X-GDLI-Console':token};
  assert.equal((await fetch(url + 'evolution/action')).status, 405);
  for (const wrong of [{}, {Origin:origin}, {'X-GDLI-Console':token}, {...headers, Origin:'https://evil.test'},
    {...headers, 'Sec-Fetch-Site':'cross-site'}, {...headers, 'X-GDLI-Console':'incorrect'}]) {
    assert.equal((await send(wrong)).status, 403);
  }
  assert.equal((await send(headers, body, '?ignored=1')).status, 403);
  assert.equal((await send(headers, {...body, candidate:'HEAD'})).status, 400);
  assert.equal((await send(headers, {...body, revision:'2'})).status, 400);
  assert.equal((await send(headers, {...body, note:''})).status, 400);
  assert.equal((await send(headers)).status, 409);
  assert.match(await (await fetch(url)).text(), /Recent sessions/);
});

test('saved landing history is read without mutation and corrupt findings do not hide healthy changes', t => {
  const root = project(t), id = 'F-' + randomUUID(), broken = 'F-' + randomUUID();
  reader(root);
  history(root,id,[opening(id), proposed(), {kind:'verdict', verdict:'keep', note:'Checked'},
    {kind:'land', projectRevision:candidate, landedAt:'2026-02-02T02:02:02.000Z'},
    {kind:'reopen', note:'Investigate a later problem'}, proposed('c'.repeat(40)), {kind:'verdict', verdict:'keep', note:'Checked'},
    {kind:'land', projectRevision:'c'.repeat(40), landedAt:'2026-02-03T02:02:02.000Z'}]);
  const brokenDir = path.join(root,'.gdli/evolution/findings',broken);
  fs.mkdirSync(brokenDir,{recursive:true});
  fs.writeFileSync(path.join(brokenDir,'00000000.json'), '{broken');
  const before = fs.readdirSync(path.join(root,'.gdli/evolution/findings',id));
  const view = evolution.readEvolution(root);
  assert.equal(view.changes.length,2);
  assert.equal(view.changes[0].attempt.projectRevision,'c'.repeat(40));
  assert.equal(view.warnings.length,1);
  assert.ok(view.warnings[0].startsWith(broken));
  assert.deepEqual(fs.readdirSync(path.join(root,'.gdli/evolution/findings',id)),before);
  assert.match(evolution.evolutionPage(root,view).body,/History warnings/);
});

test('pending proposals appear across the dashboard and in ordinary gdli status without changing their journal', async t => {
  const root = project(t), id = 'F-' + randomUUID();
  reader(root);
  history(root,id,[opening(id), proposed(), {kind:'verdict',verdict:'keep',note:'Legacy review requires host approval'}]);
  const view = evolution.readEvolution(root);
  assert.equal(view.pending.length,1);
  const {url,close} = await startDashboard(root,{port:0});
  t.after(close);
  for (const page of ['', 'reviews', 'evolution']) {
    const html = await (await fetch(url + page)).text();
    assert.match(html,/1 Evolution proposal needs approval/);
    assert.match(html,/Open proposals/);
  }
  const cli = path.resolve(__dirname,'../addons/godot_agent_cli/cli/bin/gdli.js');
  const env = {...process.env, GDLI_SESSION:'dashboard-status-test', GDLI_TRACE:'0'};
  const status = JSON.parse(execFileSync(process.execPath,[cli,'status','--json'],{cwd:root,env,encoding:'utf8',windowsHide:true}));
  assert.equal(status.ok,true);
  assert.equal(status.data.evolution.pendingCount,1);
  assert.deepEqual(status.data.evolution.pending[0],{id,revision:2,candidateRevision:candidate,claim:'Improve <inspect> usability'});
  const text = execFileSync(process.execPath,[cli,'status'],{cwd:root,env,encoding:'utf8',windowsHide:true});
  assert.match(text,/1 proposal awaiting approval/);
  assert.match(text,/gdli-evolve approve F-ID --revision N --candidate SHA/);
  assert.equal(fs.readdirSync(path.join(root,'.gdli/evolution/findings',id)).length,3);
});

test('authenticated review actions forward exact bindings and report stale host decisions as conflicts', async t => {
  const root = project(t), id = 'F-' + randomUUID();
  const installed = path.join(root,'addons/gdli_evolution');
  fs.mkdirSync(installed,{recursive:true});
  // A trusted installed-controller fixture lets this HTTP test observe the boundary
  // without creating a candidate, running an agent or delivering a real commit.
  fs.writeFileSync(path.join(installed,'worker.js'), `
    const fs = require('node:fs');
    const path = require('node:path');
    exports.approve = async (root,id,binding) => {
      if (binding.revision !== 7) throw new Error('Stale finding revision. Reload the finding and retry.');
      fs.writeFileSync(path.join(root,'review-action.json'),JSON.stringify({root,id,binding}));
      return {job:'approved'};
    };
    exports.reject = async () => ({job:'rejected'});
  `);
  const {url,close} = await startDashboard(root,{port:0});
  t.after(close);
  const html = await (await fetch(url + 'evolution')).text();
  const token = html.match(/data-token="([a-f0-9]{64})"/)[1];
  const request = (action,revision) => fetch(url + 'evolution/action',{method:'POST',
    headers:{'Content-Type':'application/json',Origin:new URL(url).origin,'X-GDLI-Console':token},
    body:JSON.stringify({action,id,revision,candidate,note:'  Inspected the exact patch  '})});
  const approved = await request('approve',7);
  assert.equal(approved.status,200);
  assert.deepEqual(await approved.json(),{job:'approved'});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'review-action.json'),'utf8')),
    {root,id,binding:{revision:7,candidate,note:'Inspected the exact patch'}});
  const stale = await request('approve',6);
  assert.equal(stale.status,409);
  assert.match((await stale.json()).error,/Stale finding revision/);
  const rejected = await request('reject',7);
  assert.deepEqual(await rejected.json(),{job:'rejected'});
});

test('candidate diff is pinned to a recorded attempt and renders local Git output as text', t => {
  const root = project(t), id = 'F-' + randomUUID();
  reader(root);
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true}).trim();
  git('init','--quiet');
  git('config','core.autocrlf','false');
  git('config','user.name','Dashboard Test'); git('config','user.email','dashboard@example.test');
  fs.writeFileSync(path.join(root,'scene.txt'),'Before\n'); git('add','scene.txt'); git('commit','-qm','Base');
  const first = git('rev-parse','HEAD');
  fs.writeFileSync(path.join(root,'scene.txt'),'<script>unsafe()</script>\n'); git('commit','-qam','Candidate');
  const second = git('rev-parse','HEAD');
  history(root,id,[opening(id), {...proposed(second),baseRevision:first}]);
  const page = evolution.diffPage(root,{id,attempt:'1'});
  assert.ok(page.body.includes(first)); assert.ok(page.body.includes(second));
  assert.match(page.body,/&lt;script&gt;unsafe\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(page.body,/<script>unsafe/);
  assert.throws(() => evolution.diffPage(root,{id,attempt:'2'}),/unavailable/);
  assert.throws(() => evolution.diffPage(root,{id:'../../other',attempt:'1'}),/valid finding/);
});
