// Observe installed controller receipts without invoking recovery, deleting stale
// executions, or advancing any Evolution work.
const fs = require('node:fs');
const path = require('node:path');
const {isRunning} = require('./processes');
const {evolutionEnabled} = require('./trace-revision');

const FINDING = /^F-[a-f0-9-]{36}$/;
const PACKET = /^E-[a-f0-9-]{36}$/;
const stages = {
  investigate:'Reviewing evidence and generating findings', acceptance:'Defining acceptance checks',
  propose:'Generating a proposal', check:'Checking a proposal', judge:'Evaluating a delivered change',
  reconcile:'Verifying proposal integration',
};
const states = {
  open:'Queued for acceptance checks', proposed:'Queued for independent review', approved:'Ready for delivery',
  'awaiting-approval':'Waiting for your approval', watching:'Waiting for development evidence',
  'suspected-regression':'Waiting for regression confirmation', drifted:'Needs a new baseline',
  'evaluation-error':'Evaluation needs attention', 'checker-error':'Evaluation needs attention',
  escalated:'Attempt budget exhausted', deferred:'Deferred', rejected:'Rejected', merged:'Merged',
  satisfied:'Prediction met', 'target-met':'Target met', superseded:'Superseded',
};
function json(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
function names(dir) {
  try { return fs.readdirSync(dir, {withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
const alive = pid => Number.isSafeInteger(pid) && pid > 1 && isRunning(pid);
const at = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;

function readProgress(root, findings = []) {
  const dir = path.join(root, '.gdli/evolution'), installed = path.join(root, 'addons/gdli_evolution');
  const result = {enabled:false, control:{paused:false,generation:0}, listener:{running:false},
    active:[], interrupted:[], retries:[], findings:[], warnings:[], lastRun:null, cadence:null, budget:null};
  const safely = (label, fn) => { try { return fn(); } catch (error) { result.warnings.push(label + ': ' + error.message); } };
  safely('Project settings', () => { result.enabled = evolutionEnabled(root); });
  safely('Control state', () => {
    const control = json(path.join(dir, 'control.json'), result.control);
    if (!control || typeof control.paused !== 'boolean' || !Number.isSafeInteger(control.generation) || control.generation < 0) throw new Error('Invalid cancellation state');
    result.control = control;
  });
  safely('Listener', () => {
    const owner = json(path.join(dir, 'listener.json'));
    result.listener = {running:alive(owner?.pid), startedAt:at(owner?.startedAt)};
  });
  safely('Schedule', () => {
    const file = path.join(installed, 'scheduler.js');
    if (fs.existsSync(file)) result.cadence = require(file).cadenceStatus(root);
  });
  safely('Last check', () => {
    const value = json(path.join(dir, 'last-run.json'));
    if (!value) return;
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid last-check record');
    result.lastRun = {at:at(value.at), job:typeof value.job === 'string' ? value.job : undefined,
      error:typeof value.error === 'string' ? value.error : undefined, reason:typeof value.reason === 'string' ? value.reason : undefined,
      findingId:FINDING.test(value.findingId || '') ? value.findingId : undefined,
      packetId:PACKET.test(value.packetId || '') ? value.packetId : undefined,
      findings:Array.isArray(value.findings) ? value.findings.filter(id => typeof id === 'string' && FINDING.test(id)) : undefined};
  });
  safely('Usage', () => {
    const file = path.join(installed, 'budgets.js');
    if (fs.existsSync(file)) {
      const budgets = require(file);
      result.budget = {limits:budgets.limits(root), usage:budgets.usage(root),
        revision:typeof budgets.configuration === 'function' ? budgets.configuration(root).revision : undefined};
    }
  });
  safely('Execution access', () => {
    const file = path.join(installed,'execution.js');
    if (fs.existsSync(file)) result.execution = require(file).settings(root).sandbox || 'stage-defaults';
  });
  safely('Executions', () => {
    for (const entry of names(path.join(dir, 'running'))) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
      safely('Execution receipt', () => {
        const value = json(path.join(dir, 'running', entry.name));
        if (!value || typeof value.stage !== 'string' || !Object.hasOwn(stages, value.stage) || !at(value.at)) throw new Error('Invalid evaluator receipt');
        const job = {stage:value.stage, label:stages[value.stage], at:value.at,
          harness:typeof value.harness==='string' ? value.harness : undefined,
          model:typeof value.model==='string' ? value.model : undefined,
          reasoning:typeof value.reasoning==='string' ? value.reasoning : undefined,
          findingId:FINDING.test(value.findingId || '') ? value.findingId : undefined,
          packetId:PACKET.test(value.packetId || '') ? value.packetId : undefined};
        const owner = alive(value.owner), child = alive(value.pid);
        if (owner && child && value.generation === result.control.generation && !result.control.paused) result.active.push(job);
        else if (owner || child) result.interrupted.push({...job, stopping:true});
        else result.interrupted.push(job);
      });
    }
  });
  safely('Retry queue', () => {
    for (const entry of names(path.join(dir, 'jobs'))) {
      if (!entry.isDirectory() || !/^(?:E-[a-f0-9-]{36}|F-[a-f0-9-]{36}-[a-z0-9-]+)$/.test(entry.name)) continue;
      safely('Retry record', () => {
        const value = json(path.join(dir, 'jobs', entry.name, 'retry.json'));
        if (!value) return;
        const findingId = /^F-[a-f0-9-]{36}/.exec(entry.name)?.[0];
        result.retries.push({jobId:entry.name, findingId, packetId:PACKET.test(entry.name) ? entry.name : undefined,
          blocked:value.exhausted === true, retryAt:Number.isFinite(value.after) ? new Date(value.after).toISOString() : undefined,
          reason:typeof value.reason === 'string' ? value.reason : undefined, failures:value.failures});
      });
    }
  });
  for (const state of findings) {
    const active = result.active.find(job => job.findingId === state.id);
    const retry = result.retries.find(job => job.findingId === state.id && job.blocked) ||
      result.retries.find(job => job.findingId === state.id && Date.parse(job.retryAt) > Date.now());
    let label = states[state.status] || state.status || 'Unknown';
    const integration=state.attempts?.at(-1)?.integration;
    const deliveryRequest=state.deliveryRequest;
    if (integration && state.status === 'awaiting-approval') label='Integration needs review';
    if (state.status==='awaiting-approval' && deliveryRequest) {
      if (deliveryRequest.status==='queued') label='Decision saved; queued for verification';
      else if (deliveryRequest.status==='verifying') label='Verifying saved decision';
      else if (['failed','blocked','cancelled'].includes(deliveryRequest.status)) label='Saved decision needs attention';
    }
    if (state.status === 'open' && Number.isSafeInteger(state.cycle)) {
      safely('Acceptance checks', () => {
        if (fs.existsSync(path.join(dir, 'acceptance', state.id, String(state.cycle).padStart(8,'0') + '.json'))) label = 'Queued for proposal';
      });
    }
    result.findings.push({id:state.id, packetId:state.packetId, claim:state.claim, status:state.status,
      label:active?.label || (retry ? retry.blocked ? 'Needs attention' : 'Waiting to retry' : label), active, retry,
      attempts:state.attempts?.length || 0, progress:state.progress,
      decision:state.decision, mergeInto:state.mergeInto, decisionHistory:state.decisionHistory || [],integration,deliveryRequest});
  }
  result.active.sort((a,b) => a.at.localeCompare(b.at));
  return result;
}

function summary(progress, installed = true) {
  const {active, control, listener, cadence, retries, interrupted} = progress;
  if (!installed) return {code:'not-installed', label:'Not installed', detail:'Install GDLI Evolution to enable automatic reviews.'};
  if (control.paused) return interrupted.some(job => job.stopping) ?
    {code:'stopping',label:'Stopping an evaluator',detail:'Evolution is paused and a previous evaluator is still shutting down.'} :
    {code:'paused',label:'Paused',detail:'Evolution is paused. Resume it to permit new work.'};
  if (active.length) return {code:active[0].stage, label:active[0].label, detail:progress.enabled ? 'An evaluator is running.' : 'A manual evaluator is running; automatic work is disabled.'};
  if (progress.findings.some(f=>['queued','verifying'].includes(f.deliveryRequest?.status))) return {code:'delivery-queued',label:'Processing saved decisions',detail:'Your decisions are saved. Git integration and agent verification continue even if you leave the dashboard.'};
  if (interrupted.some(job => job.stopping)) return {code:'interrupted',label:'Evaluator needs attention',detail:'An execution is stopping or has lost its controller. Check Evolution status before restarting it.'};
  if (!progress.enabled) return {code:'disabled',label:'Disabled',detail:'Enable GDLI Evolution in the project’s Plugins settings for automatic work.'};
  if (!listener.running) return {code:'listener-stopped',label:'Listener stopped',detail:'Automatic checks cannot run until the background listener starts.'};
  if (progress.warnings.length || interrupted.length) return {code:'attention',label:'Status needs attention',detail:'Some execution records are incomplete or unavailable. Inspect the details below.'};
  if (progress.lastRun?.error) return {code:'error',label:'The last check failed',detail:progress.lastRun.error};
  if (retries.some(job => job.blocked)) return {code:'blocked',label:'Work needs attention',detail:'An evaluator job exhausted its operational retries.'};
  if (cadence?.status === 'running') return {code:'starting',label:'Advancing Evolution work',detail:'The controller is preparing or completing the next stage.'};
  if (cadence?.retryAt && Date.parse(cadence.retryAt) > Date.now()) return {code:'backoff',label:'Waiting to retry',detail:cadence.reason || 'The next attempt is scheduled after a retry delay.'};
  if (cadence?.nextCheckAt && Date.parse(cadence.nextCheckAt) > Date.now()) return {code:'waiting-for-quiet',label:'Waiting for development to be quiet',detail:'Ordinary development commands reset the one-hour quiet period.'};
  if (cadence?.status === 'ready') return {code:'ready',label:Date.now() - Date.parse(cadence.nextCheckAt) > 60_000 ? 'Evaluation overdue' : 'Ready to evaluate',detail:'The quiet deadline has passed. The listener should begin the next check.'};
  if (progress.findings.some(f => f.status === 'awaiting-approval')) return {code:'awaiting-approval',label:'Waiting for your approval',detail:'Checked proposals are ready for your review.'};
  if (progress.findings.some(f => ['open','proposed','approved'].includes(f.status))) return {code:'queued',label:'Findings queued for work',detail:'Findings have entered the workflow. The next eligible check advances their acceptance checks, proposals or reviews.'};
  if (progress.findings.some(f => ['watching','suspected-regression'].includes(f.status))) return {code:'monitoring',label:'Waiting for development evidence',detail:'Delivered changes need more comparable use before their predictions can be checked.'};
  return {code:'waiting-for-evidence',label:'Waiting for evidence',detail:'No automatic stage is running. New development activity will schedule another check.'};
}

module.exports = {readProgress, summary, stages};
