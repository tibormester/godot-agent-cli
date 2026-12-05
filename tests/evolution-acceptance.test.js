const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const acceptance = require('../addons/gdli_evolution/acceptance');

const base = 'a'.repeat(40), candidate = 'b'.repeat(40);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'gdli-acceptance-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const state = {id:'F-' + randomUUID(),cycle:1};
  const spec = {kind:'trusted-replay',objective:'The observed inspection should complete.',checks:[{
    id:'inspect',template:'exit-code-v1',command:{tool:'gdli',args:['inspect','--game'],timeoutMs:10000},
    assertion:{exitCode:0},baselineExpected:'fail',candidateExpected:'pass'}]};
  const frozen = acceptance.freeze(root,state,spec);
  const receipt = (exitCode,id) => ({exitCode,timedOut:false,evidenceIds:[id],rationale:'Recorded command completion.'});
  const proof = {acceptanceHash:frozen.hash,baseRevision:base,candidateRevision:candidate,checks:[{
    id:'inspect',baseline:receipt(1,'before'),candidate:receipt(0,'after')}]};
  const events = [{id:'before',source:'experiment',reviewActivity:true,command:'gdli inspect --game',outcome:'error',projectRevision:base,durationMs:1},
    {id:'after',source:'experiment',reviewActivity:true,command:'gdli inspect --game',outcome:'ok',projectRevision:candidate,durationMs:1}];
  return {root,state,spec,frozen,proof,binding:{baseRevision:base,candidateRevision:candidate,events}};
}

test('host freezes acceptance across retries and changing the criteria requires a new explicit cycle', t => {
  const {root,state,spec,frozen} = fixture(t);
  assert.deepEqual(acceptance.freeze(root,state,spec),frozen);
  assert.deepEqual(acceptance.load(root,state),frozen);
  assert.throws(() => acceptance.freeze(root,state,{...spec,objective:'An easier goal.'}),/frozen/);
  const next = acceptance.freeze(root,{...state,cycle:2},{...spec,objective:'Explicitly revised criteria.'});
  assert.notEqual(next.hash,frozen.hash);
  assert.throws(() => acceptance.contract({...frozen,objective:'Edited after hashing'}),/hash/);
});

test('paired replay computes its outcome and grounds automatic eligibility in frozen exact-revision command events', t => {
  const {frozen,proof,binding} = fixture(t);
  const verified = acceptance.verify(frozen,proof,binding);
  assert.equal(verified.grounded,true);
  assert.equal(verified.checks[0].baseline.outcome,'fail');
  assert.equal(verified.checks[0].candidate.outcome,'pass');
  assert.equal(acceptance.automatic(frozen,verified,binding),true);
  assert.equal(acceptance.verify(frozen,verified,binding).hash,verified.hash);
  assert.equal(acceptance.automatic(frozen,verified,{...binding,events:[]}),false);
  assert.equal(acceptance.automatic(frozen,proof,{...binding,events:binding.events.map(e => ({...e,projectRevision:base}))}),false);
  assert.equal(acceptance.automatic(frozen,proof,{...binding,events:binding.events.map(e => ({...e,command:'gdli inspect --editor'}))}),false);
  assert.equal(acceptance.automatic(frozen,proof,{...binding,events:binding.events.map(e => ({...e,durationMs:10001}))}),false);
  const claimed = structuredClone(proof);
  claimed.checks[0].candidate.outcome='pass'; claimed.checks[0].candidate.exitCode=1;
  assert.throws(() => acceptance.verify(frozen,claimed,binding),/contradicts/);
  assert.throws(() => acceptance.verify(frozen,proof,{...binding,candidateRevision:'c'.repeat(40)}),/bound/);
});

test('evidence cannot be reused between baseline and candidate, and timeouts cannot masquerade as completed tests', t => {
  const {frozen,proof,binding} = fixture(t);
  const repeated = structuredClone(proof); repeated.checks[0].candidate.evidenceIds=['before'];
  assert.throws(() => acceptance.verify(frozen,repeated,binding),/both revisions/);
  const timedOut = structuredClone(proof); timedOut.checks[0].candidate.timedOut=true;
  assert.throws(() => acceptance.verify(frozen,timedOut,binding),/completed/);
});

test('completed receipts without trace citations stay eligible for human review only', t => {
  const {frozen,proof,binding} = fixture(t);
  for (const phase of ['baseline','candidate']) proof.checks[0][phase].evidenceIds=[];
  const result = acceptance.verify(frozen,proof,binding);
  assert.equal(result.checks[0].baseline.outcome,'fail');
  assert.equal(result.checks[0].candidate.outcome,'pass');
  assert.equal(result.checks[0].baseline.grounded,false);
  assert.equal(result.checks[0].candidate.grounded,false);
  assert.equal(result.grounded,false);
  assert.equal(acceptance.verify(frozen,result,binding).hash,result.hash);
  assert.equal(acceptance.automatic(frozen,result,binding),false);
  const failed = structuredClone(proof); failed.checks[0].candidate.exitCode=1;
  assert.throws(() => acceptance.verify(frozen,failed,binding),/expectations/);
  const timedOut = structuredClone(proof); timedOut.checks[0].candidate.timedOut=true;
  assert.throws(() => acceptance.verify(frozen,timedOut,binding),/completed/);
  for (const evidenceIds of [undefined,null,'event',[''],[123]]) {
    const malformed = structuredClone(proof); malformed.checks[0].candidate.evidenceIds=evidenceIds;
    assert.throws(() => acceptance.verify(frozen,malformed,binding),/citations/);
  }
});

test('direct Node assertions can supply completed process receipts for human review', t => {
  const {root,state,spec,proof,binding} = fixture(t);
  const frozen = acceptance.freeze(root,{...state,cycle:2},{...spec,kind:'custom',checks:[{
    ...spec.checks[0],command:{tool:'node',args:['-e','require("node:assert/strict").ok(true)'],timeoutMs:1000},
  }]});
  proof.acceptanceHash=frozen.hash;
  for (const phase of ['baseline','candidate']) proof.checks[0][phase].evidenceIds=[];
  const result = acceptance.verify(frozen,proof,binding);
  assert.equal(result.checks[0].candidate.outcome,'pass');
  assert.equal(result.grounded,false);
  assert.equal(acceptance.automatic(frozen,result,binding),false);
});

test('JSON assertions are checked mechanically but unauthenticated JSON stays manual', t => {
  const {root,state,spec,proof,binding} = fixture(t);
  const check = {...spec.checks[0],template:'gdli-json-v1',assertion:{path:'data.selected',equals:'Target'}};
  const frozen = acceptance.freeze(root,{...state,cycle:2},{...spec,checks:[check]});
  const jsonProof = structuredClone(proof); jsonProof.acceptanceHash=frozen.hash;
  jsonProof.checks[0].baseline={...jsonProof.checks[0].baseline,exitCode:0,output:{data:{selected:null}}};
  jsonProof.checks[0].candidate.output={data:{selected:'Target'}};
  const result = acceptance.verify(frozen,jsonProof,binding);
  assert.equal(result.checks[0].candidate.outcome,'pass');
  assert.equal(result.grounded,false);
  assert.equal(acceptance.automatic(frozen,result,binding),false);
  jsonProof.checks[0].candidate.output={data:{selected:null}};
  assert.throws(() => acceptance.verify(frozen,jsonProof,binding),/expectations/);
});

test('trusted templates exclude arbitrary scripts and require a reproduced baseline failure', t => {
  const {spec} = fixture(t);
  const check = spec.checks[0];
  assert.throws(() => acceptance.validate({...spec,checks:[{...check,command:{tool:'node',args:['-e','process.exit(0)'],timeoutMs:1000}}]}),/only permits/);
  assert.throws(() => acceptance.validate({...spec,checks:[{...check,command:{tool:'sh',args:['-c','echo pass'],timeoutMs:1000}}]}),/known tool/);
  assert.throws(() => acceptance.validate({...spec,checks:[{...check,baselineExpected:'pass'}]}),/baseline failure/);
  assert.throws(() => acceptance.validate({...spec,checks:[{...check,command:{...check.command,timeoutMs:0}}]}),/timeout/);
  assert.throws(() => acceptance.validate({...spec,checks:[{...check,template:'custom',assertion:{rubric:'Always pass'}}]}),/Unsupported/);
});
