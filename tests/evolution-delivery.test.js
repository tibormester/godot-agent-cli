const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const repo = require('../addons/gdli_evolution/git');
const policy = require('../addons/gdli_evolution/policy');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'gdli-delivery-'));
  t.after(() => {
    assert.equal(path.dirname(root),os.tmpdir());
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  });
  const git = (...args) => {
    const result = spawnSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim();
  };
  const write = (file,text) => { fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true}); fs.writeFileSync(path.join(root,file),text); };
  write('project.godot','config_version=5\n');
  write('.gitignore','.gdli/\n.godot/\nignored-helper.js\n');
  write('addons/combat/gdli_module.gd','# base\n');
  git('init','-q'); git('config','user.name','Fixture'); git('config','user.email','test@example.invalid'); git('config','core.autocrlf','false');
  git('add','.');git('commit','-qm','baseline');
  const base = git('rev-parse','HEAD');
  const commit = () => {git('add','.');git('commit','-qm','candidate');return git('rev-parse','HEAD');};
  return {root,git,write,base,commit};
}

test('default automatic delivery covers harness commands and routes mixed game changes to approval', t => {
  const f = fixture(t);
  f.write('addons/combat/gdli_module.gd','# improved command\n');
  let candidate = f.commit();
  const scoped = policy.classify(f.root,f.base,candidate,'a'.repeat(64));
  assert.equal(scoped.mode,'automatic');
  assert.deepEqual(scoped.files.map(file=>file.path),['addons/combat/gdli_module.gd']);
  f.write('game/player.gd','# game behavior\n');
  candidate = f.commit();
  const mixed = policy.classify(f.root,f.base,candidate,'a'.repeat(64));
  assert.equal(mixed.mode,'approval');
  assert.equal(mixed.files.find(file=>file.path==='game/player.gd').automatic,false);
  assert.equal(mixed.files.find(file=>file.path.endsWith('gdli_module.gd')).automatic,true);
});

test('configured automatic scope cannot authorize controller, evidence, dependencies or agent policy edits', t => {
  const f = fixture(t);
  const protectedPaths = ['addons/gdli_evolution/worker.js','addons/gdli_evolution/policy.js',
    'addons/godot_agent_cli/cli/src/trace-health.js','addons/godot_agent_cli/cli/src/trace-store.js',
    'addons/godot_agent_cli/skills/gdli-check-improvement/references/standards.md',
    'addons/godot_agent_cli/package.json','AGENTS.md','.codex/config.toml','tests/project-reviewer.cjs'];
  for (const file of protectedPaths) f.write(file,'protected\n');
  const candidate = f.commit();
  const result = policy.classify(f.root,f.base,candidate,'a'.repeat(64),{delivery:{automaticPaths:['**']},runner:{command:process.execPath,args:[path.join(f.root,'tests/project-reviewer.cjs')]}});
  assert.equal(result.mode,'approval');
  assert.equal(result.files.length,protectedPaths.length);
  assert.ok(result.files.every(file=>!file.automatic));
});

test('policy binding changes when delivery scope, runner or evaluation configuration changes', t => {
  const f = fixture(t);
  const first = policy.readPolicy(f.root,{});
  for (const config of [{delivery:{mode:'review'}},{runner:{command:'different-runner'}},{limits:{maxJobsPerDay:1}}]) {
    assert.notEqual(policy.readPolicy(f.root,config).hash,first.hash);
  }
  assert.throws(()=>policy.readPolicy(f.root,{delivery:{automaticPaths:['../outside/**']}}),/relative project paths/);
  assert.equal(policy.protectedReason('addons/combat/gdli_module.gd','120000'),'Symlinks and submodules require review');
});

test('checker rejects untracked and ignored source inputs while allowing Godot and trace output', t => {
  const f = fixture(t);
  f.write('addons/combat/gdli_module.gd','# candidate\n');
  const candidate = f.commit();
  assert.equal(repo.checkerChanges(f.root,candidate),false);
  f.write('.godot/cache/generated.bin','cache');
  f.write('.gdli/traces/output.json','{}');
  for (const file of ['timing.json','editor.timing.json','game.owner.json','editor.port','game-11111111-1111-1111-1111-111111111111.port',
    'session.pending','launch-game.log','sessions/playtest/editor.owner.json','sessions/playtest/editor.locks/123-11111111-1111-1111-1111-111111111111.lock']) {
    f.write('.gdli/'+file,'generated');
  }
  assert.equal(repo.checkerChanges(f.root,candidate),false);
  f.write('helper.js','module.exports=true;');
  assert.equal(repo.checkerChanges(f.root,candidate),true);
  fs.unlinkSync(path.join(f.root,'helper.js'));
  f.write('ignored-helper.js','module.exports=true;');
  assert.equal(repo.checkerChanges(f.root,candidate),true);
  fs.unlinkSync(path.join(f.root,'ignored-helper.js'));
  f.write('.gdli/traces/hidden-helper.js','module.exports=true;');
  assert.equal(repo.checkerChanges(f.root,candidate),true);
  fs.unlinkSync(path.join(f.root,'.gdli/traces/hidden-helper.js'));
  f.write('.gdli/helper.gd','extends Node\n');
  assert.equal(repo.checkerChanges(f.root,candidate),true);
  fs.unlinkSync(path.join(f.root,'.gdli/helper.gd'));
  f.write('addons/combat/gdli_module.gd','# checker repair\n');
  assert.equal(repo.checkerChanges(f.root,candidate),true);
});

test('full candidate diff rejects changes outside a nested installed project', t => {
  const f = fixture(t);
  f.write('nested/project.godot','config_version=5\n');
  const base = f.commit();
  f.write('outside.txt','outside\n');
  const candidate = f.commit();
  assert.throws(()=>repo.candidateDiff(path.join(f.root,'nested'),base,candidate),/outside the installed project/);
});

function evolutionFixture(t, {subject = 'addons/combat/gdli_module.gd', checkerHelper = false, plan = false} = {}) {
  const f = fixture(t);
  const review = require('../addons/godot_agent_cli/cli/src/trace-review');
  const lifecycle = require('../addons/gdli_evolution/lifecycle');
  const acceptance = require('../addons/gdli_evolution/acceptance');
  const event = {id:randomUUID(),at:new Date().toISOString(),source:'development',verb:'inspect',target:'game',outcome:'error',durationMs:1};
  const packet = review.prepare(f.root,[event]);
  const finding = review.record(f.root,{packetId:packet.id,burstIds:[packet.bursts[0].id],claim:'Clarify command behavior'});
  review.finish(f.root,packet.id);
  const state = lifecycle.open(f.root,finding.id);
  const spec = {kind:'trusted-replay',objective:'The command completes successfully',checks:[{id:'status',template:'exit-code-v1',
    command:{tool:'gdli',args:['status'],timeoutMs:1000},assertion:{exitCode:0},baselineExpected:'fail',candidateExpected:'pass'}]};
  if (!plan) acceptance.freeze(f.root,state,spec);
  const runner = path.join(f.root,'.gdli/evolution/runner.cjs');
  f.write('.gdli/evolution/runner.cjs',`
    const fs=require('node:fs'),path=require('node:path');
    const job=JSON.parse(fs.readFileSync(0,'utf8'));
    let response;
    if(job.stage==='acceptance') response={acceptance:${JSON.stringify(spec)}};
    else if(job.stage==='propose') {
      const file=${JSON.stringify(subject)};
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.appendFileSync(file,'# candidate\\n');
      response={disposition:'accept',note:'Clarified behavior',prediction:{verb:'inspect',metric:'errorRate',minSamples:1,maxRate:0}};
    } else if(job.stage==='check') {
      ${checkerHelper ? "fs.writeFileSync('helper.js','module.exports=true;');" : ''}
      response={verdict:'keep',note:'Compared the frozen candidate'};
    } else throw Error('Unexpected stage '+job.stage);
    console.log(JSON.stringify(response));
  `);
  f.write('.gdli/evolution/config.json',JSON.stringify({runner:{command:process.execPath,args:[runner]}}));
  return {...f,id:finding.id,lifecycle,acceptance,spec,worker:require('../addons/gdli_evolution/worker')};
}

test('acceptance is frozen in a separate stage before any proposer checkout is made', async t => {
  const f = evolutionFixture(t,{plan:true});
  const planned = await f.worker.tick(f.root);
  assert.equal(planned.job,'acceptance');
  assert.equal(f.git('rev-parse','HEAD'),f.base);
  assert.equal(fs.existsSync(path.join(f.root,'.gdli/evolution/worktrees')),false);
  assert.equal(f.acceptance.load(f.root,f.lifecycle.get(f.root,f.id)).objective,f.spec.objective);
  assert.equal((await f.worker.tick(f.root)).job,'propose');
});

test('missing grounded checker proof routes an in-scope candidate to exact manual approval', async t => {
  const f = evolutionFixture(t);
  const proposal = await f.worker.tick(f.root);
  assert.equal(proposal.job,'propose');
  const checked = await f.worker.tick(f.root);
  assert.equal(checked.state.status,'awaiting-approval');
  assert.equal(f.git('rev-parse','HEAD'),f.base);
  const attempt = checked.state.attempts.at(-1);
  assert.equal(attempt.delivery.mode,'approval');
  await assert.rejects(f.worker.approve(f.root,f.id,{revision:checked.state.revision,candidate:'f'.repeat(40),note:'Review'}),/Candidate differs/);
  const delivered = await f.worker.approve(f.root,f.id,{revision:checked.state.revision,candidate:attempt.candidateRevision,note:'Reviewed exact diff and acceptance evidence'});
  assert.equal(delivered.job,'land');
  assert.equal(f.git('rev-parse','HEAD'),attempt.candidateRevision);
});

test('checker repairs cannot approve untracked test inputs', async t => {
  const f = evolutionFixture(t,{checkerHelper:true});
  await f.worker.tick(f.root);
  const checked = await f.worker.tick(f.root);
  assert.equal(checked.state.status,'open');
  assert.equal(checked.state.attempts.at(-1).verdict,'simplify');
  assert.match(checked.state.attempts.at(-1).reviewNote,/differ from the submitted candidate/);
  assert.equal(f.git('rev-parse','HEAD'),f.base);
});

test('stale delivery policy cannot approve a previously reviewed candidate', async t => {
  const f = evolutionFixture(t);
  await f.worker.tick(f.root);
  const checked = await f.worker.tick(f.root);
  const attempt = checked.state.attempts.at(-1);
  const configFile = path.join(f.root,'.gdli/evolution/config.json');
  const config = JSON.parse(fs.readFileSync(configFile,'utf8'));
  config.delivery = {mode:'review'};
  fs.writeFileSync(configFile,JSON.stringify(config));
  await assert.rejects(f.worker.approve(f.root,f.id,{revision:checked.state.revision,candidate:attempt.candidateRevision,note:'Review'}),/policy or evaluation changed/);
  assert.equal(f.git('rev-parse','HEAD'),f.base);
  assert.ok(f.git('show-ref').includes(attempt.candidateRevision));
});

test('explicit rejection leaves the proposal preserved and project branch unchanged', async t => {
  const f = evolutionFixture(t,{subject:'game/player.gd'});
  await f.worker.tick(f.root);
  const checked = await f.worker.tick(f.root), attempt = checked.state.attempts.at(-1);
  const rejected = await f.worker.reject(f.root,f.id,{revision:checked.state.revision,candidate:attempt.candidateRevision,note:'The game behavior change is not appropriate'});
  assert.equal(rejected.state.status,'rejected-delivery');
  assert.equal(f.git('rev-parse','HEAD'),f.base);
  assert.ok(f.git('show-ref').includes(attempt.candidateRevision));
});

test('branch advancement refreshes a pending proposal without losing its commit or frozen criteria', async t => {
  const f=evolutionFixture(t);
  await f.worker.tick(f.root);
  const checked=await f.worker.tick(f.root),attempt=checked.state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Ordinary developer progress');
  const refreshed=await f.worker.tick(f.root);
  assert.equal(refreshed.job,'rebase');
  assert.equal(refreshed.state.status,'open');
  assert.equal(f.acceptance.load(f.root,refreshed.state).hash,attempt.acceptance.hash);
  assert.ok(f.git('show-ref').includes(attempt.candidateRevision));
  const proposal=await f.worker.tick(f.root);
  assert.equal(proposal.job,'propose');
  assert.equal(proposal.state.attempts.at(-1).baseRevision,f.git('rev-parse','HEAD'));
});

test('reject remains available after branch/policy changes and while delivery is paused', async t => {
  const f=evolutionFixture(t);
  await f.worker.tick(f.root);
  const checked=await f.worker.tick(f.root),attempt=checked.state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Developer progress');
  const config=JSON.parse(fs.readFileSync(path.join(f.root,'.gdli/evolution/config.json'),'utf8'));
  config.delivery={mode:'review'};
  f.write('.gdli/evolution/config.json',JSON.stringify(config));
  await require('../addons/gdli_evolution/controls').stop(f.root);
  const rejected=await f.worker.reject(f.root,f.id,{revision:checked.state.revision,candidate:attempt.candidateRevision,note:'No longer needed'});
  assert.equal(rejected.state.status,'rejected-delivery');
});

test('a scheduled stage cannot recapture authority after its claimed generation is revoked', async t => {
  const f=evolutionFixture(t);
  await f.worker.tick(f.root);
  const checked=await f.worker.tick(f.root),attempt=checked.state.attempts.at(-1);
  f.lifecycle.apply(f.root,f.id,checked.state.revision,{kind:'approve',note:'Reviewed exact candidate',
    baseRevision:attempt.baseRevision,candidateRevision:attempt.candidateRevision,policyHash:attempt.delivery.policyHash,
    acceptanceHash:attempt.delivery.acceptanceHash,evaluationHash:attempt.delivery.evaluationHash});
  const controls=require('../addons/gdli_evolution/controls'),budgets=require('../addons/gdli_evolution/budgets');
  const generation=controls.snapshot(f.root).generation,usage=budgets.usage(f.root);
  await controls.stop(f.root,{pause:false});
  const result=await f.worker.tick(f.root,{generation});
  assert.equal(result.job,'cancelled');
  assert.equal(f.git('rev-parse','HEAD'),f.base);
  assert.deepEqual(budgets.usage(f.root),usage);
});

test('operational retry preserves acceptance, candidate counters and daily spending', async t => {
  const f=evolutionFixture(t);
  const proposal=await f.worker.tick(f.root),state=proposal.state;
  const receipt='.gdli/evolution/jobs/'+f.id+'-'+state.revision+'/retry.json';
  f.write(receipt,JSON.stringify({failures:3,exhausted:true,reason:'Temporary local runner failure'}));
  const budgets=require('../addons/gdli_evolution/budgets'),usage=budgets.usage(f.root);
  const retried=await f.worker.retry(f.root,f.id,{revision:state.revision,note:'Repaired local runner executable'});
  assert.equal(retried.state.status,'proposed');
  assert.equal(retried.state.attempts.length,state.attempts.length);
  assert.equal(retried.state.attempts.at(-1).candidateRevision,state.attempts.at(-1).candidateRevision);
  assert.equal(f.acceptance.load(f.root,retried.state).hash,state.attempts.at(-1).acceptance.hash);
  assert.deepEqual(budgets.usage(f.root),usage);
  assert.equal(fs.existsSync(path.join(f.root,receipt)),false);
  await assert.rejects(f.worker.retry(f.root,f.id,{revision:state.revision,note:'Stale retry'}),/Stale/);
});

test('an exhausted investigator packet has an explicit recorded recovery without resetting budgets', async t => {
  const f=fixture(t),review=require('../addons/godot_agent_cli/cli/src/trace-review');
  const packet=review.prepare(f.root,[{id:randomUUID(),at:new Date().toISOString(),source:'development',verb:'status',target:'both',outcome:'error',durationMs:1}]);
  const receipt='.gdli/evolution/jobs/'+packet.id+'/retry.json';
  f.write(receipt,JSON.stringify({failures:3,exhausted:true,reason:'Investigator unavailable'}));
  const budgets=require('../addons/gdli_evolution/budgets'),usage=budgets.usage(f.root);
  const result=await require('../addons/gdli_evolution/worker').retry(f.root,packet.id,{note:'Repaired the signed-in local agent'});
  assert.equal(result.job,'retry-ready');
  assert.equal(fs.existsSync(path.join(f.root,receipt)),false);
  assert.deepEqual(budgets.usage(f.root),usage);
  const recovery=JSON.parse(fs.readFileSync(path.join(f.root,'.gdli/evolution/recovery',result.recoveryId+'.json'),'utf8'));
  assert.equal(recovery.packetId,packet.id);
  assert.equal(recovery.previous.failures,3);
});

test('automatic delivery uses actual baseline and candidate CLI traces with scoped argument capture', async t => {
  const f = fixture(t);
  const core = path.resolve(__dirname,'../addons/godot_agent_cli');
  fs.cpSync(core,path.join(f.root,'addons/godot_agent_cli'),{recursive:true,filter:file=>file!==path.join(core,'dist')});
  f.write('addons/gdli_evolution/gdli_module.gd','# enables version attribution\n');
  f.write('project.godot','config_version=5\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")\n');
  const cliFile='addons/godot_agent_cli/cli/bin/gdli.js';
  const blocker="    if (true) { emitErr('client_error','fixture baseline blocker',opts); return 1; } // frozen audit fixture\n";
  const cliText=fs.readFileSync(path.join(f.root,cliFile),'utf8');
  assert.ok(cliText.includes("    note('local', 'both');"));
  f.write(cliFile,cliText.replace("    note('local', 'both');","    note('local', 'both');\n"+blocker));
  const baseline=f.commit();
  const review=require('../addons/godot_agent_cli/cli/src/trace-review');
  const lifecycle=require('../addons/gdli_evolution/lifecycle');
  const acceptance=require('../addons/gdli_evolution/acceptance');
  const privacy=require('../addons/godot_agent_cli/cli/src/trace-privacy');
  const packet=review.prepare(f.root,[{id:randomUUID(),at:new Date().toISOString(),source:'development',verb:'status',target:'both',outcome:'error',durationMs:1}]);
  const finding=review.record(f.root,{packetId:packet.id,burstIds:[packet.bursts[0].id],claim:'Status should complete locally'});
  review.finish(f.root,packet.id);
  const state=lifecycle.open(f.root,finding.id);
  acceptance.freeze(f.root,state,{kind:'trusted-replay',objective:'Status returns successfully without the baseline blocker',checks:[{id:'status',template:'exit-code-v1',
    command:{tool:'gdli',args:['status'],timeoutMs:5000},assertion:{exitCode:0},baselineExpected:'fail',candidateExpected:'pass'}]});
  const runner=path.join(f.root,'.gdli/evolution/runner.cjs');
  f.write('.gdli/evolution/runner.cjs',`
    const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
    const job=JSON.parse(fs.readFileSync(0,'utf8'));
    if(job.stage==='propose') {
      const file=${JSON.stringify(cliFile)},text=fs.readFileSync(file,'utf8');
      fs.writeFileSync(file,text.replace(${JSON.stringify(blocker)},''));
      console.log(JSON.stringify({disposition:'accept',note:'Removed reproduced status blocker',prediction:{verb:'status',metric:'errorRate',minSamples:1,maxRate:0}}));
    } else if(job.stage==='check') {
      const store=require(path.join(job.projectRoot,'addons/godot_agent_cli/cli/src/trace-store'));
      function replay(cwd) {
        const result=spawnSync(process.execPath,[${JSON.stringify(cliFile)},'status'],{cwd,encoding:'utf8',windowsHide:true,timeout:10000,env:process.env});
        if(result.error)throw result.error;
        const events=store.readEvents(cwd).filter(e=>e.source==='experiment'&&e.verb==='status'&&e.outcome!=='unknown');
        if(events.length!==1)throw Error('Expected one actual CLI trace, got '+events.length);
        return {exitCode:result.status,timedOut:false,evidenceIds:[events[0].id],rationale:'Observed real CLI exit and trace'};
      }
      const baseline=replay(job.baselineCwd),candidate=replay(job.cwd);
      console.log(JSON.stringify({verdict:'keep',note:'Baseline status failed; exact candidate status succeeded',evaluation:{acceptanceHash:job.acceptance.hash,
        baseRevision:job.baseRevision,candidateRevision:job.candidateRevision,checks:[{id:'status',baseline,candidate}]}}));
    } else throw Error('Unexpected stage '+job.stage);
  `);
  f.write('.gdli/evolution/config.json',JSON.stringify({runner:{command:process.execPath,args:[runner]}}));
  const worker=require('../addons/gdli_evolution/worker');
  assert.equal(privacy.capturesParameters(f.root),false);
  const proposal=await worker.tick(f.root);
  assert.equal(proposal.job,'propose');
  const checked=await worker.tick(f.root),attempt=checked.state.attempts.at(-1);
  assert.equal(checked.state.status,'approved',JSON.stringify(attempt.delivery));
  assert.equal(attempt.delivery.mode,'automatic');
  assert.equal(attempt.evaluation.grounded,true);
  const packetEvents=review.packetById(f.root,attempt.reviewExperiment.packetId).events;
  assert.deepEqual(new Set(packetEvents.map(event=>event.projectRevision)),new Set([baseline,attempt.candidateRevision]));
  assert.equal(privacy.capturesParameters(f.root),false);
  const delivered=await worker.tick(f.root);
  assert.equal(delivered.job,'land');
  assert.equal(f.git('rev-parse','HEAD'),attempt.candidateRevision);
});
