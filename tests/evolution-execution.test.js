const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {evaluate,writeJSON} = require('../addons/gdli_evolution/evaluator');
const controls = require('../addons/gdli_evolution/controls');
const budgets = require('../addons/gdli_evolution/budgets');
const {isRunning} = require('../addons/godot_agent_cli/cli/src/processes');

function fixture(t,source,limits) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'gdli-execution-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const runnerFile = path.join(root,'runner.cjs');
  fs.writeFileSync(runnerFile,source);
  writeJSON(path.join(root,'.gdli/evolution/config.json'),{limits});
  const runner = {command:process.execPath,args:[runnerFile]};
  return {root,run:(key='one',stage='investigate') => evaluate({stage,cwd:root,projectRoot:root},runner,
    path.join(root,'.gdli/evolution/jobs',key),{root,generation:controls.snapshot(root).generation})};
}

async function until(predicate) {
  const deadline=Date.now()+8000;
  while (!predicate() && Date.now()<deadline) await delay(20);
  assert.ok(predicate(),'Timed out waiting for evaluator');
}

test('cached evaluator responses do not spend again, failures count, and daily invocation limits stop launches', async t => {
  const p=fixture(t,"process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({findings:[]})));",{maxJobsPerDay:2});
  assert.deepEqual(await p.run(),{findings:[]});
  assert.deepEqual(await p.run(),{findings:[]});
  assert.equal(budgets.usage(p.root).jobs,1);
  await p.run('two');
  await assert.rejects(p.run('three'),error => error.code==='EVOLUTION_BUDGET' && Boolean(error.retryAt));
  assert.equal(budgets.usage(p.root).jobs,2);
  assert.deepEqual(controls.running(p.root),[]);
});

test('active evaluator receipts link their stage to the exact finding and evidence packet', async t => {
  const p=fixture(t,"process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>console.log('{}'),180));");
  const findingId='F-'+require('node:crypto').randomUUID(), packetId='E-'+require('node:crypto').randomUUID();
  const jobDir=path.join(p.root,'.gdli/evolution/jobs',findingId+'-cycle-1-acceptance');
  const job=evaluate({stage:'acceptance',cwd:p.root,findingId,packet:{id:packetId}},
    {command:process.execPath,args:[path.join(p.root,'runner.cjs')]},jobDir,{root:p.root,generation:0});
  await until(()=>controls.running(p.root).length===1);
  const receipt=controls.running(p.root)[0];
  assert.equal(receipt.findingId,findingId);
  assert.equal(receipt.packetId,packetId);
  assert.equal(receipt.jobId,path.basename(jobDir));
  assert.equal(receipt.stage,'acceptance');
  await job;
  assert.deepEqual(controls.running(p.root),[]);
});

test('runtime limits terminate the evaluator and count failed invocations', async t => {
  const p=fixture(t,'process.stdin.resume();setInterval(()=>{},1000);',{evaluatorTimeoutMs:180,maxJobsPerDay:1});
  await assert.rejects(p.run(),/runtime limit/);
  assert.equal(budgets.usage(p.root).jobs,1);
  assert.deepEqual(controls.running(p.root),[]);
  await assert.rejects(p.run('again'),error=>error.code==='EVOLUTION_BUDGET');
});

test('stop cancels an evaluator and its child before acknowledgement, invalidates receipts and blocks delivery until resumed', async t => {
  const p=fixture(t,`const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
    process.stdin.resume();
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    fs.writeFileSync(path.join(process.cwd(),'child.json'),JSON.stringify({parent:process.pid,pid:child.pid}));
    setInterval(()=>{},1000);`);
  const generation=controls.snapshot(p.root).generation;
  const promise=p.run();
  const rejected=assert.rejects(promise,error=>error.code==='EVOLUTION_CANCELLED');
  const childFile=path.join(p.root,'child.json');
  await until(()=>fs.existsSync(childFile));
  const pid=JSON.parse(fs.readFileSync(childFile));
  assert.equal(isRunning(pid.pid),true);
  const stopped=await controls.stop(p.root);
  await rejected;
  assert.equal(stopped.stopped,true);
  assert.equal(isRunning(pid.parent),false);
  assert.equal(isRunning(pid.pid),false);
  assert.deepEqual(controls.running(p.root),[]);
  assert.equal(fs.existsSync(path.join(p.root,'.gdli/evolution/jobs/one/response.json')),false);
  let landed=false;
  await assert.rejects(controls.withDeliveryFence(p.root,generation,()=>{landed=true;}),error=>error.code==='EVOLUTION_CANCELLED');
  assert.equal(landed,false);
  await controls.resume(p.root);
  await assert.rejects(controls.withDeliveryFence(p.root,generation,()=>{}),error=>error.code==='EVOLUTION_CANCELLED');
  await controls.withDeliveryFence(p.root,controls.snapshot(p.root).generation,()=>{landed=true;});
  assert.equal(landed,true);
});

test('a resumed stage cannot reuse a cached response from its revoked generation', async t => {
  const p=fixture(t,"process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({findings:[]})));",{maxJobsPerDay:3});
  await p.run();
  await controls.stop(p.root);
  await controls.resume(p.root);
  await p.run();
  assert.equal(budgets.usage(p.root).jobs,2);
});

test('a missing executable is a bounded failed invocation rather than an unhandled subprocess error', async t => {
  const p=fixture(t,'',{maxJobsPerDay:1});
  await assert.rejects(evaluate({stage:'investigate',cwd:p.root,projectRoot:p.root},
    {command:path.join(p.root,'not-installed'),args:[]},path.join(p.root,'job'),{root:p.root,generation:0}),/evaluator failed/);
  assert.equal(budgets.usage(p.root).jobs,1);
});

test('failure to publish an execution receipt cannot leave a live untracked evaluator', async t => {
  const p=fixture(t,'process.stdin.resume();setInterval(()=>{},1000);');
  fs.writeFileSync(path.join(p.root,'.gdli/evolution/running'),'occupied');
  const before=Date.now();
  await assert.rejects(p.run(),/EEXIST|ENOTDIR/);
  assert.ok(Date.now()-before<5000,'Post-spawn setup faults must terminate promptly');
  assert.equal(budgets.usage(p.root).jobs,1);
  fs.unlinkSync(path.join(p.root,'.gdli/evolution/running'));
  assert.deepEqual(controls.running(p.root),[]);
  assert.equal((await controls.stop(p.root)).stopped,true);
});
