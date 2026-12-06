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

test('candidate staging tolerates ignored Godot output and excludes runtime files while preserving literal paths and deletions', t => {
  const f=fixture(t), work=repo.checkout(f.root,'generated-output',f.base);
  const write=(file,text)=>{fs.mkdirSync(path.dirname(path.join(work.cwd,file)),{recursive:true});fs.writeFileSync(path.join(work.cwd,file),text);};
  write('.gitignore','.godot/\n'); // Trace output need not be ignored to be excluded.
  write('.godot/imported/cache','generated');
  write('.gdli/traces/events/private.json','runtime');
  // Windows forbids control characters (like \n) in filenames at the OS level,
  // with no long-path escape; substitute a still-exotic but Windows-legal name
  // there so the bracket/pathspec coverage survives without the literal newline.
  const literal = process.platform==='win32' ? 'tests/literal[1] case.cjs' : 'tests/literal[1]\ncase.cjs';
  write(literal,'// regression\n');
  fs.rmSync(path.join(work.cwd,'addons/combat/gdli_module.gd'));
  const candidate=repo.pinCandidate(f.root,work,f.base,'generated-output');
  const changes=repo.candidateDiff(f.root,f.base,candidate);
  assert.deepEqual(changes.map(file=>file.path).sort(),['.gitignore','addons/combat/gdli_module.gd',literal]);
  assert.equal(changes.find(file=>file.path==='addons/combat/gdli_module.gd').status,'D');
  repo.release(f.root,work);
});

test('integration reconstructs the Git merge instead of trusting an amended interrupted checkout', t => {
  const f=fixture(t), proposal=repo.checkout(f.root,'original',f.base);
  fs.appendFileSync(path.join(proposal.cwd,'addons/combat/gdli_module.gd'),'# approved patch\n');
  const original=repo.pinCandidate(f.root,proposal,f.base,'original');
  repo.release(f.root,proposal);
  f.git('commit','--allow-empty','-qm','Branch progress');
  const base=f.git('rev-parse','HEAD'), work=repo.checkout(f.root,'integration',base);
  const first=repo.mergeCandidate(f.root,work,base,original,'integration').candidate;
  const expectedTree=repo.git(work.cwd,'rev-parse',first+'^{tree}');
  fs.appendFileSync(path.join(work.cwd,'addons/combat/gdli_module.gd'),'# unreviewed amendment\n');
  repo.git(work.cwd,'add','.');
  repo.git(work.cwd,'commit','--amend','--no-edit');
  assert.notEqual(repo.git(work.cwd,'rev-parse','HEAD^{tree}'),expectedTree);
  const retried=repo.mergeCandidate(f.root,work,base,original,'integration').candidate;
  assert.equal(repo.git(work.cwd,'rev-parse',retried+'^{tree}'),expectedTree);
  assert.doesNotMatch(fs.readFileSync(path.join(work.cwd,'addons/combat/gdli_module.gd'),'utf8'),/unreviewed amendment/);
  assert.equal(f.git('rev-parse','HEAD'),base);
  repo.release(f.root,work);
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
  f.write('.godot/mono/temp/bin/Debug/Game.dll','compiled assembly');
  f.write('.godot/mono/temp/obj/Debug/ref/Game.dll','reference assembly');
  f.write('.godot/mono/temp/obj/Debug/Game.AssemblyInfo.cs','// generated');
  f.write('backend/Combat/Combat.csproj','<Project />');
  const builtCandidate=f.commit();
  f.write('backend/Combat/bin/Debug/net8.0/Combat.dll','compiled assembly');
  f.write('backend/Combat/obj/Debug/net8.0/Combat.AssemblyInfo.cs','// generated');
  f.write('backend/Combat/obj/Debug/net8.0/Combat.AssemblyInfo.cs.uid','uid');
  f.write('.gdli/traces/output.json','{}');
  for (const file of ['timing.json','editor.timing.json','game.owner.json','editor.port','game-11111111-1111-1111-1111-111111111111.port',
    'session.pending','launch-game.log','sessions/playtest/editor.owner.json','sessions/playtest/editor.locks/123-11111111-1111-1111-1111-111111111111.lock']) {
    f.write('.gdli/'+file,'generated');
  }
  assert.equal(repo.checkerChanges(f.root,builtCandidate),false);
  assert.equal(repo.checkerBuildOutputs(f.root).length,6);
  for (const file of ['.godot/cache/helper.dll','.godot/mono/temp/bin/Debug/helper.js','.godot/helper.cs']) {
    f.write(file,'unexpected executable');
    assert.equal(repo.checkerChanges(f.root,builtCandidate),true);
    fs.unlinkSync(path.join(f.root,file));
  }
  f.write('helper.js','module.exports=true;');
  assert.equal(repo.checkerChanges(f.root,builtCandidate),true);
  fs.unlinkSync(path.join(f.root,'helper.js'));
  f.write('ignored-helper.js','module.exports=true;');
  assert.equal(repo.checkerChanges(f.root,builtCandidate),true);
  fs.unlinkSync(path.join(f.root,'ignored-helper.js'));
  f.write('.gdli/traces/hidden-helper.js','module.exports=true;');
  assert.equal(repo.checkerChanges(f.root,builtCandidate),true);
  fs.unlinkSync(path.join(f.root,'.gdli/traces/hidden-helper.js'));
  f.write('.gdli/helper.gd','extends Node\n');
  assert.equal(repo.checkerChanges(f.root,builtCandidate),true);
  fs.unlinkSync(path.join(f.root,'.gdli/helper.gd'));
  f.write('addons/combat/gdli_module.gd','# checker repair\n');
  assert.equal(repo.checkerChanges(f.root,builtCandidate),true);
});

test('full candidate diff rejects changes outside a nested installed project', t => {
  const f = fixture(t);
  f.write('nested/project.godot','config_version=5\n');
  const base = f.commit();
  f.write('outside.txt','outside\n');
  const candidate = f.commit();
  assert.throws(()=>repo.candidateDiff(path.join(f.root,'nested'),base,candidate),/outside the installed project/);
});

function evolutionFixture(t, {subject = 'addons/combat/gdli_module.gd', checkerHelper = false, checkerBuild = false, reconcileMode='keep', attemptLimits, plan = false} = {}) {
  const f = fixture(t);
  const review = require('../addons/godot_agent_cli/cli/src/trace-review');
  const lifecycle = require('../addons/gdli_evolution/lifecycle');
  const acceptance = require('../addons/gdli_evolution/acceptance');
  const event = {id:randomUUID(),at:new Date().toISOString(),source:'development',verb:'inspect',target:'game',outcome:'error',durationMs:1};
  const packet = review.prepare(f.root,[event]);
  const finding = review.record(f.root,{packetId:packet.id,burstIds:[packet.bursts[0].id],claim:'Clarify command behavior'});
  review.finish(f.root,packet.id);
  const state = lifecycle.open(f.root,finding.id,attemptLimits);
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
      const file=job.findingId===${JSON.stringify(finding.id)} ? ${JSON.stringify(subject)} : 'addons/combat/other.gd';
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.appendFileSync(file,'# candidate\\n');
      response={disposition:'accept',note:'Clarified behavior',prediction:{verb:'inspect',metric:'errorRate',minSamples:1,maxRate:0}};
    } else if(job.stage==='check') {
      ${checkerHelper ? "fs.writeFileSync('helper.js','module.exports=true;');" : ''}
      ${checkerBuild ? "fs.mkdirSync('.godot/mono/temp/bin/Debug',{recursive:true});fs.writeFileSync('.godot/mono/temp/bin/Debug/Game.dll','compiled assembly');" : ''}
      response={verdict:'keep',note:'Compared the frozen candidate'};
    } else if(job.stage==='reconcile') {
      const mode=${JSON.stringify(reconcileMode)}, calls=path.join(job.projectRoot,'.gdli/evolution/reconciliation-calls.jsonl');
      const previous=fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\\n').length:0;
      fs.appendFileSync(calls,JSON.stringify({base:job.baseRevision,candidate:job.candidateRevision})+'\\n');
      if(mode==='advance' && previous===0) require('node:child_process').execFileSync('git',['commit','--allow-empty','-qm','Progress during verification'],{cwd:job.projectRoot});
      if(mode==='source-edit') fs.writeFileSync('unexpected-helper.js','module.exports=true;');
      function receipt(cwd,revision,outcome) {
        if(mode==='no-citations') return {exitCode:outcome==='error'?1:0,timedOut:false,evidenceIds:[],rationale:'Observed process completion without GDLI events'};
        const id=require('node:crypto').randomUUID(),at=new Date().toISOString();
        const folder=path.join(cwd,'.gdli/traces/events',at.slice(0,10),'experiment',at.slice(11,13));
        fs.mkdirSync(folder,{recursive:true});
        fs.writeFileSync(path.join(folder,id+'.json'),JSON.stringify({id,at,durationMs:1,source:'experiment',reviewActivity:true,
          projectRevision:revision,command:'gdli status',verb:'status',target:'both',stage:'dispatch',outcome,harness:'human'}));
        return {exitCode:outcome==='error'?1:0,timedOut:false,evidenceIds:[id],rationale:'Mock runner compared the exact revision'};
      }
      const baseline=receipt(job.baselineCwd,job.baseRevision,'error'),candidate=receipt(job.cwd,job.candidateRevision,'ok');
      response={verdict:mode==='reject'?'reject':'keep',note:'Verified the clean integration and preserved the earlier change',evaluation:{
        acceptanceHash:job.acceptance.hash,baseRevision:job.baseRevision,candidateRevision:job.candidateRevision,
        checks:[{id:'status',baseline,candidate}]}};
      if(mode==='bad-proof') response.evaluation.candidateRevision='f'.repeat(40);
      if(mode==='unknown-citation') baseline.evidenceIds=['not-an-observed-call'];
      if(mode==='policy-change') {
        const file=path.join(job.projectRoot,'.gdli/evolution/config.json'),config=JSON.parse(fs.readFileSync(file,'utf8'));
        fs.writeFileSync(file,JSON.stringify({...config,delivery:{mode:'review'}}));
      }
      if(mode==='wait') {
        fs.writeFileSync(path.join(job.projectRoot,'.gdli/evolution/reconciliation-ready'),'ready');
        setInterval(()=>{},1000);
        return;
      }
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

test('an operational Git staging failure retains the completed evaluator response for retry', async t => {
  const f=evolutionFixture(t);
  t.mock.method(repo,'pinCandidate',()=>{throw new Error('Transient index lock');});
  await assert.rejects(f.worker.tick(f.root),/Transient index lock/);
  const state=f.lifecycle.get(f.root,f.id);
  const dir=path.join(f.root,'.gdli/evolution/jobs',f.id+'-'+state.revision);
  assert.ok(fs.existsSync(dir+'-propose/response.json'));
  const budgets=require('../addons/gdli_evolution/budgets');
  assert.equal(budgets.usage(f.root).jobs,1);
  t.mock.restoreAll();
  const retryFile=path.join(dir,'retry.json'), retry=JSON.parse(fs.readFileSync(retryFile,'utf8'));
  fs.writeFileSync(retryFile,JSON.stringify({...retry,after:0}));
  assert.equal((await f.worker.tick(f.root)).job,'propose');
  assert.equal(budgets.usage(f.root).jobs,1,'Retry must reuse the completed evaluator result');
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

test('normal .NET build outputs preserve the checker verdict and require human delivery review', async t => {
  const f=evolutionFixture(t,{checkerBuild:true});
  await f.worker.tick(f.root);
  const checked=await f.worker.tick(f.root);
  assert.equal(checked.state.status,'awaiting-approval');
  const attempt=checked.state.attempts.at(-1);
  assert.equal(attempt.verdict,'keep');
  assert.equal(attempt.delivery.mode,'approval');
  assert.ok(attempt.delivery.reasons.some(reason=>reason.includes('.NET build outputs')));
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

test('branch advancement preserves the reviewed proposal until approval reconciles and verifies it', async t => {
  const f=evolutionFixture(t);
  await f.worker.tick(f.root);
  const checked=await f.worker.tick(f.root),attempt=checked.state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Ordinary developer progress');
  const refreshed=await f.worker.tick(f.root);
  assert.equal(refreshed.job,'awaiting-approval');
  assert.equal(refreshed.state.status,'awaiting-approval');
  assert.equal(f.acceptance.load(f.root,refreshed.state).hash,attempt.acceptance.hash);
  assert.ok(f.git('show-ref').includes(attempt.candidateRevision));
  const base=f.git('rev-parse','HEAD');
  const note='x'.repeat(8000);
  const delivered=await f.worker.approve(f.root,f.id,{revision:checked.state.revision,candidate:attempt.candidateRevision,note});
  assert.equal(delivered.job,'land');
  assert.equal(delivered.reconciled,true);
  const integrated=delivered.state.attempts.at(-1);
  assert.equal(integrated.baseRevision,base);
  assert.equal(integrated.reconciliation.candidateRevision,attempt.candidateRevision);
  assert.equal(delivered.state.attempts[0].candidateRevision,attempt.candidateRevision);
  assert.equal(integrated.reconciliation.reviewNote,note);
  assert.equal(integrated.approval.note,note);
  assert.equal(integrated.evaluation.candidateRevision,integrated.candidateRevision);
  assert.equal(integrated.approval.candidateRevision,integrated.candidateRevision);
});

test('two proposals from the same base can be approved together and deliver only after integration verification', async t => {
  const f=evolutionFixture(t), review=require('../addons/godot_agent_cli/cli/src/trace-review');
  await f.worker.tick(f.root);
  const first=(await f.worker.tick(f.root)).state, firstAttempt=first.attempts.at(-1);
  const source=review.finding(f.root,f.id);
  const other=review.record(f.root,{packetId:source.packetId,burstIds:source.burstIds,claim:'A separate command improvement'});
  const secondState=f.lifecycle.open(f.root,other.id);
  f.acceptance.freeze(f.root,secondState,f.spec);
  await f.worker.tick(f.root);
  const second=(await f.worker.tick(f.root)).state, secondAttempt=second.attempts.at(-1);
  assert.equal(secondAttempt.baseRevision,firstAttempt.baseRevision);
  const delivered=await Promise.all([
    f.worker.approve(f.root,first.id,{revision:first.revision,candidate:firstAttempt.candidateRevision,note:'Reviewed first change'}),
    f.worker.approve(f.root,second.id,{revision:second.revision,candidate:secondAttempt.candidateRevision,note:'Reviewed second change'}),
  ]);
  assert.deepEqual(delivered.map(result=>result.job),['land','land']);
  assert.equal(delivered[1].reconciled,true);
  assert.match(fs.readFileSync(path.join(f.root,'addons/combat/gdli_module.gd'),'utf8'),/candidate/);
  assert.match(fs.readFileSync(path.join(f.root,'addons/combat/other.gd'),'utf8'),/candidate/);
  const integrated=delivered[1].state.attempts.at(-1);
  assert.equal(integrated.baseRevision,firstAttempt.candidateRevision);
  assert.equal(integrated.reconciliation.candidateRevision,secondAttempt.candidateRevision);
  assert.equal(integrated.approval.candidateRevision,f.git('rev-parse','HEAD'));
  assert.equal(fs.readFileSync(path.join(f.root,'.gdli/evolution/reconciliation-calls.jsonl'),'utf8').trim().split('\n').length,1);
});

test('Git conflicts keep the original proposal pending without running an agent or changing the project', async t => {
  const f=evolutionFixture(t);
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1);
  f.write('addons/combat/gdli_module.gd','# conflicting developer change\n');
  const head=f.commit();
  const result=await f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note:'Review'});
  assert.equal(result.job,'reconciliation-blocked');
  assert.match(result.reason,/Conflicting files: addons\/combat\/gdli_module.gd/);
  assert.equal(result.state.status,'awaiting-approval');
  assert.equal(result.state.attempts.length,1);
  assert.equal(f.git('rev-parse','HEAD'),head);
  assert.equal(fs.existsSync(path.join(f.root,'.gdli/evolution/reconciliation-calls.jsonl')),false);
});

test('human approval delivers a verified integration without GDLI trace citations', async t => {
  const f=evolutionFixture(t,{reconcileMode:'no-citations'});
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Advance branch');
  const delivered=await f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note:'Reviewed process results and approved the patch'});
  assert.equal(delivered.job,'land');
  assert.equal(delivered.reconciled,true);
  const integrated=delivered.state.attempts.at(-1);
  assert.equal(integrated.evaluation.grounded,false);
  assert.deepEqual(integrated.evaluation.checks[0].candidate.evidenceIds,[]);
  assert.equal(integrated.delivery.mode,'approval');
  assert.equal(integrated.approval.note,'Reviewed process results and approved the patch');
  assert.equal(f.git('rev-parse','HEAD'),integrated.candidateRevision);
});

for (const mode of ['reject','bad-proof','source-edit','unknown-citation']) test('integration verification '+mode+' cannot authorize delivery', async t => {
  const f=evolutionFixture(t,{reconcileMode:mode});
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Advance branch');
  const head=f.git('rev-parse','HEAD');
  const result=await f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note:'Review'});
  assert.equal(result.job,'reconciliation-blocked');
  assert.equal(result.state.status,'awaiting-approval');
  assert.equal(result.state.attempts.length,1);
  assert.equal(result.state.attempts[0].candidateRevision,attempt.candidateRevision);
  assert.equal(f.git('rev-parse','HEAD'),head);
  assert.ok(result.state.attempts[0].integration.note);
});

test('a policy change during integration cannot inherit the earlier approval', async t => {
  const f=evolutionFixture(t,{reconcileMode:'policy-change'});
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Branch progress');
  const head=f.git('rev-parse','HEAD');
  await assert.rejects(f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note:'Review'}),/policy changed during integration/);
  assert.equal(f.git('rev-parse','HEAD'),head);
  assert.equal(f.lifecycle.get(f.root,f.id).revision,state.revision);
});

test('integration variants preserve candidate allowances and approved delivery recovers after ordinary branch progress', async t => {
  const f=evolutionFixture(t,{attemptLimits:{maxAttempts:2,maxTotalAttempts:2}});
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1);
  f.write('developer-note.txt','An ordinary project change\n');
  const waiting=await f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note:'Reviewed before the developer commit'});
  assert.equal(waiting.job,'waiting');
  assert.equal(f.lifecycle.get(f.root,f.id).status,'approved');
  f.commit();
  const delivered=await f.worker.tick(f.root);
  assert.equal(delivered.job,'land');
  assert.equal(delivered.reconciled,true);
  assert.match(fs.readFileSync(path.join(f.root,'developer-note.txt'),'utf8'),/ordinary project change/);
  assert.equal(delivered.state.attempts.length,2);
  const corrected=f.lifecycle.apply(f.root,f.id,delivered.state.revision,{kind:'correction',note:'An explicit follow-up'});
  assert.equal(corrected.status,'open','Reconciliation did not consume the second candidate allowance');
});

test('a saved approval resumes only its exact patch and cancellation generation', async t=>{
  const f=evolutionFixture(t), controls=require('../addons/gdli_evolution/controls');
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1), note='Saved user review';
  f.write('developer-note.txt','Uncommitted work delays delivery\n');
  await f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note});
  const generation=controls.snapshot(f.root).generation;
  await assert.rejects(f.worker.resumeApproval(f.root,f.id,{candidate:attempt.candidateRevision,note:'Another review',generation}),/no longer matches/);
  await assert.rejects(f.worker.resumeApproval(f.root,f.id,{candidate:'f'.repeat(40),note,generation}),/no longer matches/);
  fs.rmSync(path.join(f.root,'developer-note.txt'));
  const result=await f.worker.resumeApproval(f.root,f.id,{candidate:attempt.candidateRevision,note,generation});
  assert.equal(result.job,'land');
  await controls.stop(f.root);await controls.resume(f.root);
  await assert.rejects(f.worker.resumeApproval(f.root,f.id,{candidate:attempt.candidateRevision,note,generation}),/cancelled/);
});

test('approval automatically verifies again if the branch advances while the integration agent runs', async t => {
  const f=evolutionFixture(t,{reconcileMode:'advance'});
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Advance before approval');
  const result=await f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note:'Review'});
  assert.equal(result.job,'land');
  const calls=fs.readFileSync(path.join(f.root,'.gdli/evolution/reconciliation-calls.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(calls.length,2);
  assert.notEqual(calls[0].base,calls[1].base);
  assert.equal(result.state.attempts.at(-1).baseRevision,calls[1].base);
});

test('stop cancels approval-time verification and cannot authorize its reconciled candidate', async t => {
  const f=evolutionFixture(t,{reconcileMode:'wait'}), controls=require('../addons/gdli_evolution/controls');
  await f.worker.tick(f.root);
  const state=(await f.worker.tick(f.root)).state, attempt=state.attempts.at(-1);
  f.git('commit','--allow-empty','-qm','Advance branch');
  const head=f.git('rev-parse','HEAD');
  const pending=f.worker.approve(f.root,f.id,{revision:state.revision,candidate:attempt.candidateRevision,note:'Review'});
  const cancelled=assert.rejects(pending,error=>error.code==='EVOLUTION_CANCELLED');
  const marker=path.join(f.root,'.gdli/evolution/reconciliation-ready');
  for(let i=0;i<400&&!fs.existsSync(marker);i++) await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(fs.existsSync(marker));
  await controls.stop(f.root);
  await cancelled;
  const latest=f.lifecycle.get(f.root,f.id);
  assert.equal(latest.status,'awaiting-approval');
  assert.equal(latest.revision,state.revision);
  assert.equal(f.git('rev-parse','HEAD'),head);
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
