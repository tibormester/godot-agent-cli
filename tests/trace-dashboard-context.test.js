const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const review=require('../addons/godot_agent_cli/cli/src/trace-review');
const evolution=require('../addons/godot_agent_cli/cli/src/trace-dashboard-evolution');
const handoff=require('../addons/godot_agent_cli/cli/src/trace-dashboard-context');
const {startDashboard}=require('../addons/godot_agent_cli/cli/src/trace-dashboard');
const base='a'.repeat(40),candidate='b'.repeat(40);
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gdli handoff ' $(false) `false`-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  fs.writeFileSync(path.join(root,'project.godot'),'config_version=5');
  fs.mkdirSync(path.join(root,'addons/gdli_evolution'),{recursive:true});
  fs.writeFileSync(path.join(root,'addons/gdli_evolution/lifecycle.js'),'module.exports=require('+JSON.stringify(require.resolve('../addons/gdli_evolution/lifecycle'))+');');
  fs.symlinkSync(path.resolve('addons/godot_agent_cli'),path.join(root,'addons/godot_agent_cli'),process.platform==='win32'?'junction':'dir');
  const packet=review.prepare(root,[{id:randomUUID(),at:new Date().toISOString(),durationMs:1,source:'development',harness:'human',verb:'inspect',target:'game',outcome:'error'}]);
  const recorded=review.record(root,{packetId:packet.id,burstIds:[packet.bursts[0].id],claim:'Held modifiers do not match <input> state.'});
  const finding=review.finding(root,recorded.id);
  review.finish(root,packet.id);
  const dir=path.join(root,'.gdli/evolution/findings',finding.id);
  fs.mkdirSync(dir,{recursive:true});
  const entries=[{kind:'opened',id:finding.id,claim:finding.claim,status:'open',packetId:packet.id,traceRevision:0},
    {kind:'propose',baseRevision:base,candidateRevision:candidate,branch:'refs/heads/main',note:'Preserve held keys; use proper modifier ownership.',
      acceptance:{hash:'c'.repeat(64),objective:'Make logical and physical state agree.',checks:[{id:'hold',baselineExpected:'fail',candidateExpected:'pass'}]},
      prediction:{rubric:'Do later calls need modifier workarounds?',minSamples:6},
      delivery:{mode:'approval',reasons:['Custom comparison requires review'],files:[{path:'addons/input.gd'}]}},
    {kind:'verdict',verdict:'keep',note:'Compared both revisions; candidate passes. Full gameplay is unverified.',
      evaluation:{grounded:false,checks:[{id:'hold',baseline:{outcome:'fail'},candidate:{outcome:'pass'}}]}}];
  function append(event) {const revision=entries.length;entries.push(event);write(event,revision);}
  function write(event,revision) {fs.writeFileSync(path.join(dir,String(revision).padStart(8,'0')+'.json'),JSON.stringify({...event,schema:1,revision,at:new Date().toISOString()}));}
  entries.forEach(write);
  const snapshot=()=>fs.readdirSync(dir).sort().map(file=>fs.readFileSync(path.join(dir,file),'utf8'));
  return {root,packet,finding,append,snapshot};
}

test('finding handoffs summarize exact review scope with portable, safely quoted retrieval commands',t=>{
  const f=fixture(t),before=f.snapshot();
  const text=handoff.context(f.root,{id:f.finding.id,attempt:'1'},'http://127.0.0.1:12345',evolution.readEvolution(f.root));
  for(const expected of [f.finding.claim,'finding revision 2','Proposal attempt 1',base,candidate,'Custom comparison requires review',
    'Full gameplay is unverified','reviewer-reported','baseline fail; candidate pass','Do later calls need modifier workarounds?',
    'http://127.0.0.1:12345/finding?id='+f.finding.id,'http://127.0.0.1:12345/evolution/diff?id='+f.finding.id+'&attempt=1',
    "'findings' '"+f.finding.id,"'history' '"+f.finding.id,"'report' '--packet' '"+f.packet.id,"'show'",'--context',"'cat' '.gdli/traces/reviews/packets/"]) assert.ok(text.includes(expected),expected);
  assert.match(text,/does not approve delivery/);
  assert.doesNotMatch(text,/--note|data-token|X-GDLI-Console/);
  const cd=text.split('\n').find(line=>line.startsWith('cd -- '));
  const native=fs.realpathSync(f.root);
  // sh itself is the portability check here. On a real POSIX host `sh` never
  // rewrites a path; on Windows it's Git's MSYS sh, which maps known mounts
  // (like the real TEMP directory) to a POSIX view, e.g. '/tmp/...'. Resolve
  // the expectation through that same mapping so the round trip is exact
  // instead of comparing a native path against the shell's own POSIX view of it.
  const expected=process.platform==='win32' ? execFileSync('cygpath',['-u',native],{encoding:'utf8'}).trim() : native;
  assert.equal(execFileSync('sh',['-c',cd+'\npwd'],{encoding:'utf8'}).trim(),expected);
  const command=text.split('\n').find(line=>line.startsWith("'node'") && line.includes("'findings'"));
  const output=JSON.parse(execFileSync('sh',['-c',cd+'\n'+command],{encoding:'utf8',env:{...process.env,NODE_NO_WARNINGS:'1'}}));
  assert.ok(JSON.stringify(output).includes(f.finding.claim));
  assert.deepEqual(f.snapshot(),before);
});

test('historical proposal handoffs remain pinned and never substitute a newer candidate',t=>{
  const f=fixture(t),newCandidate='d'.repeat(40);
  f.append({kind:'correction',note:'A later observation'});
  f.append({kind:'propose',baseRevision:candidate,candidateRevision:newCandidate,note:'Replacement patch'});
  const text=handoff.context(f.root,{id:f.finding.id,attempt:'1'},'http://127.0.0.1:12345',evolution.readEvolution(f.root));
  assert.match(text,/finding revision 4/);assert.match(text,/Proposal attempt 1/);
  assert.ok(text.includes(`Candidate revision: ${candidate}`));assert.ok(!text.includes(`Candidate revision: ${newCandidate}`));
  assert.throws(()=>handoff.context(f.root,{id:f.finding.id,attempt:'9'},'http://127.0.0.1:12345',evolution.readEvolution(f.root)),/attempt is unavailable/);
});

test('packet handoffs include frozen evidence, linked findings and complete saved JSON retrieval',t=>{
  const f=fixture(t),view=evolution.readEvolution(f.root);
  const text=handoff.context(f.root,{id:f.packet.id},'http://127.0.0.1:12345',view);
  assert.ok(text.includes(f.packet.id));assert.match(text,/1 captured calls; 1 bursts/);
  assert.ok(text.includes(f.finding.id));assert.ok(text.includes(f.packet.bursts[0].id));
  assert.ok(text.includes('00000001.json'));assert.match(text,/--offset pages further calls/);
  const raw=text.split('\n').find(line=>line.startsWith("'cat'"));
  assert.equal(JSON.parse(execFileSync('sh',['-c',raw],{cwd:f.root,encoding:'utf8'})).id,f.packet.id);
});

test('finding exports work without an installed Evolution controller',t=>{
  const f=fixture(t);fs.rmSync(path.join(f.root,'addons/gdli_evolution'),{recursive:true});
  const text=handoff.context(f.root,{id:f.finding.id},'http://127.0.0.1:12345',evolution.readEvolution(f.root));
  assert.match(text,/not entered into Evolution/);assert.ok(text.includes(f.finding.claim));
  assert.ok(!text.includes("'history'"));
});

test('dashboard offers copy controls and a read-only, same-origin context endpoint without credentials',async t=>{
  const f=fixture(t),dashboard=await startDashboard(f.root,{port:0});t.after(dashboard.close);
  const before=f.snapshot(),url=dashboard.url+'evolution/context?id='+f.finding.id+'&attempt=1';
  const response=await fetch(url);assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/text\/plain/);
  const text=await response.text();assert.ok(text.includes(dashboard.url+'finding?id='+f.finding.id));
  for(const route of ['evolution','finding?id='+f.finding.id,'packet?id='+f.packet.id]) {
    const html=await(await fetch(dashboard.url+route)).text();assert.match(html,/Copy review context/);
    const token=html.match(/data-token="([a-f0-9]+)"/)[1];assert.ok(!text.includes(token));
  }
  assert.equal((await fetch(url,{method:'POST'})).status,405);
  assert.equal((await fetch(url,{headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
  for(const query of ['id=../../secret','id='+f.finding.id+'&attempt=-1','id='+f.packet.id+'&attempt=1','id='+f.finding.id+'&path=secret','id='+f.finding.id+'&id='+f.finding.id]) {
    assert.equal((await fetch(dashboard.url+'evolution/context?'+query)).status,400,query);
  }
  assert.equal((await fetch(dashboard.url+'evolution/context?id=F-'+randomUUID())).status,404);
  assert.deepEqual(f.snapshot(),before);
});
