const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const requests = require('../addons/gdli_evolution/delivery-requests');
const controls = require('../addons/gdli_evolution/controls');
const evolution = require('../addons/godot_agent_cli/cli/src/trace-dashboard-evolution');
const {startDashboard} = require('../addons/godot_agent_cli/cli/src/trace-dashboard');
const candidate='b'.repeat(40);
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'gdli-delivery-requests-'));
  fs.writeFileSync(path.join(root,'project.godot'),'config_version=5');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  function proposal() {
    const id='F-'+randomUUID(), dir=path.join(root,'.gdli/evolution/findings',id);
    const original=path.join(root,'.gdli/traces/reviews/findings',id);
    fs.mkdirSync(original,{recursive:true});
    fs.writeFileSync(path.join(original,'00000000.json'),JSON.stringify({schema:1,id,claim:'A proposal',kind:'claim',at:new Date().toISOString(),packetId:'E-'+randomUUID(),burstIds:['B-0123456789ab']}));
    fs.mkdirSync(dir,{recursive:true});
    const events=[{kind:'opened',id,claim:'A proposal',status:'open',traceRevision:1},
      {kind:'propose',baseRevision:'a'.repeat(40),candidateRevision:candidate,note:'Fix it',prediction:{metric:'errorRate',minSamples:2,maxRate:0}},
      {kind:'verdict',verdict:'keep',note:'Checked'}];
    events.forEach((e,revision)=>fs.writeFileSync(path.join(dir,String(revision).padStart(8,'0')+'.json'),JSON.stringify({...e,schema:1,revision,at:new Date().toISOString()})));
    return {action:'approve',id,revision:2,candidate,note:'Reviewed this exact patch'};
  }
  return {root,proposal};
}
async function until(check) {
  for(let i=0;i<250;i++) {if(check()) return;await delay(20);}
  throw new Error('Timed out waiting for saved decisions');
}

test('all decisions are durable before verification and remain visible across refreshes',async t=>{
  const f=fixture(t), first=f.proposal(), second=f.proposal(), launch=()=>{};
  const one=await requests.enqueue(f.root,first,{launch});
  const two=await requests.enqueue(f.root,second,{launch});
  assert.equal(one.status,'queued');assert.equal(two.status,'queued');
  assert.equal((await requests.enqueue(f.root,second,{launch})).id,two.id);
  assert.equal(requests.list(f.root).length,2);
  let release;
  const gate=new Promise(resolve=>release=resolve), calls=[];
  const running=requests.drain(f.root,{worker:{approve:async(root,id,binding)=>{
    calls.push({id,binding});if(id===first.id) await gate;return {job:'land'};
  }}});
  await until(()=>calls.length===1);
  assert.deepEqual(requests.list(f.root).map(r=>r.status),['verifying','queued']);
  assert.equal(requests.list(f.root)[1].findingId,second.id);
  assert.ok(!JSON.stringify(requests.list(f.root)).includes(first.note));
  await requests.drain(f.root,{worker:{approve:()=>{throw new Error('Duplicate runner');}}});
  release();await running;
  assert.deepEqual(calls.map(c=>c.id),[first.id,second.id]);
  assert.equal(calls[1].binding.candidate,second.candidate);
  assert.deepEqual(requests.list(f.root).map(r=>r.status),['delivered','delivered']);
});

test('a failed saved decision does not discard later decisions and cancelled generations cannot resume',async t=>{
  const f=fixture(t), first=f.proposal(), second=f.proposal(), launch=()=>{};
  await requests.enqueue(f.root,first,{launch});await requests.enqueue(f.root,second,{launch});
  await requests.drain(f.root,{worker:{approve:async(root,id)=>{if(id===first.id)throw new Error('Actual integration failure');return {job:'land'};}}});
  assert.deepEqual(requests.list(f.root).map(r=>r.status),['failed','delivered']);
  assert.equal(requests.list(f.root)[0].message,'Actual integration failure');
  const retry=await requests.enqueue(f.root,first,{launch});
  assert.notEqual(retry.id,requests.list(f.root)[0].id);
  await controls.stop(f.root);await controls.resume(f.root);
  await requests.drain(f.root,{worker:{approve:()=>{throw new Error('Cancelled decision executed');}}});
  assert.equal(requests.list(f.root).at(-1).status,'cancelled');
  await assert.rejects(requests.enqueue(f.root,{...second,revision:0},{launch}),/proposal changed/);
});

test('runner recovery recognizes a landed original approval without repeating it',async t=>{
  const f=fixture(t), body=f.proposal(), request=await requests.enqueue(f.root,body,{launch:()=>{}});
  const dir=path.join(f.root,'.gdli/evolution/findings',body.id);
  for(const [revision,event] of [[3,{kind:'approve',note:body.note}],[4,{kind:'land',projectRevision:candidate,landedAt:new Date().toISOString()}]]) {
    fs.writeFileSync(path.join(dir,String(revision).padStart(8,'0')+'.json'),JSON.stringify({...event,schema:1,revision,at:new Date().toISOString()}));
  }
  const file=path.join(f.root,'.gdli/evolution/delivery-requests',request.id+'.json');
  const saved=JSON.parse(fs.readFileSync(file));saved.status='verifying';fs.writeFileSync(file,JSON.stringify(saved));
  await requests.drain(f.root,{worker:{approve:()=>{throw new Error('Delivered twice');}}});
  assert.equal(requests.list(f.root)[0].status,'delivered',requests.list(f.root)[0].message);
});

test('HTTP decisions survive dashboard shutdown and a fresh page reports saved status',async t=>{
  const f=fixture(t), first=f.proposal(), second=f.proposal();
  const installed=path.join(f.root,'addons/gdli_evolution');
  fs.mkdirSync(path.dirname(installed),{recursive:true});
  fs.cpSync(path.resolve('addons/gdli_evolution'),installed,{recursive:true});
  fs.symlinkSync(path.resolve('addons/godot_agent_cli'),path.join(f.root,'addons/godot_agent_cli'),process.platform==='win32'?'junction':'dir');
  fs.writeFileSync(path.join(installed,'worker.js'),`
    const fs=require('node:fs'),path=require('node:path');
    const {setTimeout:delay}=require('node:timers/promises');
    exports.approve=async(root,id)=>{
      for(let i=0;!fs.existsSync(path.join(root,'release'));i++) {if(i>250)throw new Error('Test release timed out');await delay(20);}
      fs.appendFileSync(path.join(root,'processed'),id+'\\n');
      return {job:'land'};
    };
  `);
  const dashboard=await startDashboard(f.root,{port:0});
  t.after(dashboard.close);
  const html=await(await fetch(dashboard.url+'evolution')).text();
  const token=html.match(/data-token="([a-f0-9]{64})"/)[1], origin=new URL(dashboard.url).origin;
  for(const body of [first,second]) {
    const response=await fetch(dashboard.url+'evolution/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-GDLI-Console':token},body:JSON.stringify(body)});
    assert.equal(response.status,202);assert.equal((await response.json()).request.status,'queued');
  }
  await until(()=>requests.list(f.root)[0]?.status==='verifying');
  const fresh=await(await fetch(dashboard.url+'evolution')).text();
  assert.match(fresh,/Verifying saved approval/);assert.match(fresh,/Approval queued/);
  assert.match(fresh,/Your decisions are saved/);
  const status=await(await fetch(dashboard.url+'evolution',{headers:{'X-GDLI-Evolution-Status':'1'}})).json();
  assert.equal(status.requests.length,2);
  await dashboard.close();
  fs.writeFileSync(path.join(f.root,'release'),'continue');
  await until(()=>requests.list(f.root).every(r=>r.status==='delivered'));
  assert.deepEqual(fs.readFileSync(path.join(f.root,'processed'),'utf8').trim().split('\n'),[first.id,second.id]);
  const view=evolution.readEvolution(f.root);
  assert.equal(view.requests.length,2);
});

test('recovery resumes only the verified integration belonging to the saved user decision',async t=>{
  for(const matches of [true,false]) {
    const f=fixture(t), body=f.proposal();
    await requests.enqueue(f.root,body,{launch:()=>{}});
    const dir=path.join(f.root,'.gdli/evolution/findings',body.id), integrated='c'.repeat(40);
    const entries=[{kind:'reconciled-proposal',baseRevision:'a'.repeat(40),candidateRevision:integrated,
      reconciliation:{candidateRevision:body.candidate,reviewNote:matches ? body.note : 'Another decision'},
      prediction:{metric:'errorRate',minSamples:2,maxRate:0}},
      {kind:'verdict',verdict:'keep',note:'Verified integration',evaluation:{hash:'test'}}];
    entries.forEach((e,i)=>fs.writeFileSync(path.join(dir,String(i+3).padStart(8,'0')+'.json'),JSON.stringify({...e,schema:1,revision:i+3,at:new Date().toISOString()})));
    let received;
    await requests.drain(f.root,{worker:{approve:async(root,id,binding)=>{
      if(binding.revision!==4 || binding.candidate!==integrated) throw new Error('Stale finding revision');
      received=binding;return {job:'land'};
    }}});
    assert.equal(requests.list(f.root)[0].status,matches ? 'delivered' : 'failed');
    assert.equal(Boolean(received),matches);
  }
});
