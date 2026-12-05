// Persist the exact user decision before acknowledging it. The detached runner
// owns verification; closing a browser or restarting a dashboard cannot lose it.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {spawn} = require('node:child_process');
const {withModeLock, isRunning} = require('../godot_agent_cli/cli/src/processes');
const {readJSON, writeJSON} = require('./runtime-state');
const controls = require('./controls');
const lifecycle = require('./lifecycle');

const directory = root => path.join(controls.folder(root),'delivery-requests');
const locked = (root, fn) => withModeLock(root,'delivery-requests','evolution',fn);
const pending = request => ['queued','verifying'].includes(request.status);
const publicRequest = ({id,findingId,revision,candidate,action,status,createdAt,updatedAt,message}) =>
  ({id,findingId,revision,candidate,action,status,createdAt,updatedAt,message});
function records(root) {
  let names;
  try { names=fs.readdirSync(directory(root)); }
  catch (error) { if (error.code==='ENOENT') return []; throw error; }
  return names.filter(name=>/^[a-f0-9-]{36}\.json$/.test(name)).map(name=>readJSON(path.join(directory(root),name)))
    .sort((a,b)=>a.sequence-b.sequence || a.id.localeCompare(b.id));
}
const list = root => records(root).map(publicRequest);
const save = (root, request) => writeJSON(path.join(directory(root),request.id+'.json'),request);

async function enqueue(root, body, {launch=start}={}) {
  if (!body || !['approve','reject'].includes(body.action) || !/^F-[a-f0-9-]{36}$/.test(body.id || '') ||
      !Number.isSafeInteger(body.revision) || body.revision<0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(body.candidate || '') ||
      typeof body.note!=='string' || !body.note.trim() || body.note.length>8000) throw new Error('Invalid saved delivery decision.');
  const request=await locked(root,()=>{
    const control=controls.snapshot(root);
    controls.assertActive(root,control.generation);
    const previous=records(root).findLast(item=>item.findingId===body.id && item.revision===body.revision &&
      item.candidate===body.candidate && item.action===body.action && item.note===body.note && item.generation===control.generation);
    // Retrying a POST after losing its response must not apply a decision twice.
    if (previous && ['queued','verifying','delivered','completed'].includes(previous.status)) return previous;
    if (records(root).some(item=>item.findingId===body.id && pending(item))) throw new Error('A decision for this finding is already queued or being verified.');
    const state=lifecycle.get(root,body.id), attempt=state.attempts.at(-1);
    if (state.status!=='awaiting-approval' || state.revision!==body.revision || attempt?.candidateRevision!==body.candidate) {
      throw new Error('This proposal changed. Reload its current status before reviewing it.');
    }
    const at=new Date().toISOString();
    const sequence=records(root).reduce((max,item)=>Math.max(max,item.sequence),0)+1;
    const request={id:randomUUID(),sequence,findingId:body.id,revision:body.revision,candidate:body.candidate,
      action:body.action,note:body.note,generation:control.generation,status:'queued',createdAt:at,updatedAt:at,
      message:body.action==='approve' ? 'Approval saved. Queued for delivery verification.' : 'Rejection saved. Queued for processing.'};
    save(root,request);
    return request;
  });
  if (pending(request)) await launch(root);
  return publicRequest(request);
}

function start(root) {
  if (!records(root).some(pending)) return;
  fs.mkdirSync(directory(root),{recursive:true});
  const log=fs.openSync(path.join(directory(root),'runner.log'),'a',0o600);
  let child;
  try { child=spawn(process.execPath,[__filename,root],{cwd:root,detached:true,windowsHide:true,stdio:['ignore',log,log]}); }
  finally { fs.closeSync(log); }
  return new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('spawn',()=>{child.unref();resolve();});
  });
}

async function drain(root, {worker=require('./worker')}={}) {
  const ownerFile=path.join(directory(root),'runner.json'), token=randomUUID();
  const acquired=await locked(root,()=>{
    const owner=readJSON(ownerFile);
    if (Number.isSafeInteger(owner?.pid) && owner.pid>1 && isRunning(owner.pid)) return false;
    writeJSON(ownerFile,{pid:process.pid,token});
    return true;
  });
  if (!acquired) return;
  try {
    for (;;) {
      const request=await locked(root,()=>{
        const request=records(root).find(pending);
        if (!request) {
          // Release ownership under the enqueue lock so a concurrent enqueue
          // either reaches this loop or starts its own runner.
          fs.rmSync(ownerFile,{force:true});
          return;
        }
        request.status='verifying'; request.updatedAt=new Date().toISOString();
        request.message=request.action==='approve' ? 'Approval saved. Checking Git integration and verifying the candidate.' : 'Processing saved rejection.';
        save(root,request);
        return request;
      });
      if (!request) return;
      try {
        controls.assertActive(root,request.generation);
        const state=lifecycle.get(root,request.findingId);
        const delivered=state.attempts.find(attempt=>attempt.landedAt && attempt.approval?.note===request.note &&
          (attempt.candidateRevision===request.candidate || attempt.reconciliation?.candidateRevision===request.candidate));
        let result;
        if (request.action==='approve' && delivered) result={job:'land'};
        else if (request.action==='approve' && state.status==='approved') result=await worker.resumeApproval(root,request.findingId,{
          candidate:request.candidate,note:request.note,generation:request.generation});
        else if (request.action==='approve' && state.status==='awaiting-approval' &&
            state.attempts.at(-1)?.reconciliation?.candidateRevision===request.candidate &&
            state.attempts.at(-1)?.reconciliation?.reviewNote===request.note && state.attempts.at(-1)?.evaluation) {
          // Interrupted after the verified integration was journaled, before
          // its exact approval. The original user decision still binds it.
          result=await worker.approve(root,request.findingId,{revision:state.revision,
            candidate:state.attempts.at(-1).candidateRevision,note:request.note,generation:request.generation});
        }
        else result=await worker[request.action](root,request.findingId,{revision:request.revision,
          candidate:request.candidate,note:request.note,generation:request.generation});
        request.status=result.job==='reconciliation-blocked' ? 'blocked' : result.job==='land' ? 'delivered' : 'completed';
        request.message=result.reason || (result.job==='land' ? 'Approved and delivered.' : result.job==='waiting' ? 'Approval recorded. Delivery is waiting for a clean checkout.' : 'Decision recorded.');
      } catch (error) {
        request.status=error.code==='EVOLUTION_CANCELLED' ? 'cancelled' : 'failed';
        request.message=error.message;
      }
      request.updatedAt=new Date().toISOString();
      save(root,request);
    }
  } finally {
    await locked(root,()=>{if(readJSON(ownerFile)?.token===token) fs.rmSync(ownerFile,{force:true});});
  }
}

if (require.main===module) drain(process.argv[2]).catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={enqueue,list,start,drain};
