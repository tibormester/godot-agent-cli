const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const review = require('../godot_agent_cli/cli/src/trace-review');
const {buildReport} = require('../godot_agent_cli/cli/src/trace-report');
const {readReportEvents} = require('../godot_agent_cli/cli/src/trace-store');
const {checkHealth} = require('../godot_agent_cli/cli/src/trace-health');
const {withModeLock} = require('../godot_agent_cli/cli/src/processes');
const lifecycle = require('./lifecycle');
const repo = require('./git');
const {evaluate, writeJSON} = require('./evaluator');
const {preserve} = require('./experiments');
const policy = require('./policy');
const acceptance = require('./acceptance');
const controls = require('./controls');
const budgets = require('./budgets');
const {setCaptureParameters} = require('../godot_agent_cli/cli/src/trace-privacy');

const folder = root => path.join(root, '.gdli', 'evolution');
function settings(root) {
  const file = path.join(folder(root), 'config.json');
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  for (const key of ['minBursts', 'minThreads', 'maxAttempts', 'maxTotalAttempts']) {
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key] < 1)) throw new Error('Invalid ' + key);
  }
  if (config.runner && (typeof config.runner.command !== 'string' || !config.runner.command ||
      (config.runner.args !== undefined && (!Array.isArray(config.runner.args) || !config.runner.args.every(a => typeof a === 'string'))))) {
    throw new Error('runner requires a command and optional string arguments.');
  }
  policy.readPolicy(root, config);
  budgets.limits(root, config.limits);
  require('./execution').settings(root,config.execution);
  require('./evaluators').validate(config.evaluators);
  return config;
}

function evidencePacket(root, id, burstIds) {
  const packet = review.packetById(root, id);
  const report = buildReport(packet.events, {source:packet.source, groups:packet.bursts, limit:30,
    ...(burstIds && {only:burstIds, expand:burstIds, rows:10})});
  return {id:packet.id, summary:report.summary, patterns:report.patterns, bursts:report.bursts};
}
const jobFolder = (root, key) => path.join(folder(root), 'jobs', key);
async function runStage(root, job, key, config, context) {
  const request = {...job, projectRoot:root,
    gdli:path.join(root, 'addons', 'godot_agent_cli', 'cli', 'bin', 'gdli.js')};
  const response = await evaluate(request, config.runner, jobFolder(root, key), {root, generation:context.generation, limits:config.limits, execution:config.execution});
  controls.assertActive(root, context.generation);
  return response;
}
function applyResponse(root, key, fn) {
  try { return fn(); }
  catch (error) {
    // Invalid agent output is retryable with a fresh response; immutable history is authoritative.
    fs.rmSync(path.join(jobFolder(root, key), 'response.json'), {force:true});
    throw error;
  }
}

// A broken evaluator for one issue must leave room for other findings on later wakes.
async function dispatch(root, key, findingId, run, config) {
  const file = path.join(jobFolder(root, key), 'retry.json');
  const retry = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
  if (retry?.exhausted) return {job:'blocked', jobId:key, findingId, reason:retry.reason};
  if (retry && Date.now() < retry.after) {
    return {job:'waiting', findingId, retryAt:new Date(retry.after).toISOString(), reason:retry.reason};
  }
  try {
    const result = await run();
    if (retry) fs.rmSync(file, {force:true});
    return result;
  } catch (error) {
    if (error.code === 'STALE_REVISION') return {job:'superseded', findingId};
    if (['EVOLUTION_STOPPED', 'EVOLUTION_CANCELLED'].includes(error.code)) throw error;
    if (error.code === 'EVOLUTION_BUDGET') return {job:'waiting', findingId, reason:error.message, retryAt:error.retryAt};
    const failures = (retry?.failures || 0) + 1;
    const maxFailures = budgets.limits(root, config?.limits).maxOperationalFailures;
    if (maxFailures !== null && failures >= maxFailures) {
      writeJSON(file, {failures, exhausted:true, reason:error.message});
      return {job:'blocked', jobId:key, findingId, reason:'Operational failure limit reached: ' + error.message};
    }
    const delay = Math.min(30, 2 ** Math.min(failures, 5)) * 60_000;
    writeJSON(file, {failures, after:Date.now() + delay, reason:error.message});
    throw error;
  }
}

async function intake(root, packet, config, context) {
  const key = packet.id;
  const existing = review.findingPage(root, {source:'development'}).items.map(f => ({id:f.id, claim:f.claim}));
  const output = await runStage(root, {stage:'investigate', cwd:root, packet:evidencePacket(root, key), existing}, key, config, context);
  return applyResponse(root, key, () => {
    if (!Array.isArray(output.findings)) throw new Error('The investigator must return a findings array.');
    const previous = review.findings(root, {packetId:key});
    const ids = new Set(previous.map(f => f.id));
    for (const item of output.findings) {
      if (previous.some(f => f.packetId === key && f.claim === item.claim?.trim())) continue;
      const match = item.findingId || existing.find(f => f.claim === item.claim?.trim())?.id;
      if (match) {
        if (!existing.some(f => f.id === match)) throw new Error('Unknown development finding ' + match);
        if (!ids.has(match)) review.record(root, {findingId:match, kind:'verification', note:item.claim,
          packetId:key, burstIds:item.burstIds, by:'GDLI Evolution intake'});
        ids.add(match);
      } else {
        const result = review.record(root, {packetId:key, claim:item.claim, burstIds:item.burstIds});
        previous.push(review.finding(root, result.id));
        ids.add(result.id);
      }
    }
    review.finish(root, key);
    return {job:'investigate', packetId:key, findings:[...ids]};
  });
}

async function candidateStage(root, state, config, context) {
  const propose = state.status === 'open';
  const stage = propose ? 'propose' : 'check';
  const key = state.id + '-' + state.revision + '-' + stage;
  const attempt = state.attempts.at(-1);
  const currentBranch = repo.branch(root);
  if (propose && !currentBranch) return {job:'waiting', findingId:state.id, reason:'The installed checkout is on a detached HEAD.'};
  let contract = acceptance.load(root, state);
  if (propose && !contract) {
    const acceptanceKey = state.id + '-cycle-' + state.cycle + '-acceptance';
    const response = await runStage(root, {stage:'acceptance', cwd:root, finding:review.finding(root, state.id),
      findingId:state.id, cycle:state.cycle, packet:evidencePacket(root, state.packetId, state.burstIds)},
    acceptanceKey, config, context);
    return applyResponse(root,acceptanceKey,()=>{
      if (['defer','reject','merge'].includes(response.disposition)) {
        const next=lifecycle.apply(root,state.id,state.revision,{kind:'decision',disposition:response.disposition,
          mergeInto:response.mergeInto,note:response.note});
        return {job:'acceptance',findingId:state.id,state:next};
      }
      const frozen=acceptance.freeze(root,state,response.acceptance);
      return {job:'acceptance',findingId:state.id,acceptance:frozen};
    });
  }
  const origin = path.join(jobFolder(root, key), 'origin.json');
  if (!fs.existsSync(origin)) writeJSON(origin, {base:propose ? repo.head(root) : attempt.candidateRevision, branch:currentBranch});
  const original = JSON.parse(fs.readFileSync(origin, 'utf8'));
  const work = repo.checkout(root, key, original.base);
  const baselineWork = propose ? null : repo.checkout(root,key + '-baseline',attempt.baseRevision);
  if (!propose) {
    // Capture replay arguments in disposable comparison worktrees only. The
    // observed project's privacy setting remains under the developer's control.
    setCaptureParameters(work.cwd,true);
    setCaptureParameters(baselineWork.cwd,true);
  }
  const finding = review.finding(root, state.id);
  const prior = state.attempts.map(a => ({baseRevision:a.baseRevision, candidateRevision:a.candidateRevision,
    prediction:a.prediction, baseline:a.baseline, status:a.status, verdict:a.verdict, lastWindow:a.verifications.at(-1)}));
  const health = propose ? undefined : checkHealth(work.cwd, attempt.baseRevision);
  const output = await runStage(root, {stage, findingId:state.id, finding, attempt, attempts:prior, acceptance:contract,
    ...(baselineWork && {baselineCwd:baselineWork.cwd}),
    corrections:lifecycle.history(root, state.id).filter(entry => ['correction','reopen'].includes(entry.kind)),
    health,
    packet:evidencePacket(root, finding.packetId, finding.burstIds), cwd:work.cwd,
    baseRevision:propose ? original.base : attempt.baseRevision,
    candidateRevision:propose ? undefined : attempt.candidateRevision}, key, config, context);
  const citation = preserve(root,baselineWork ? [baselineWork.cwd,work.cwd] : work.cwd,key);
  const experiment = citation ? {experiment:citation} : {};
  // Git failures are operational; keep the evaluator response for a retry.
  // Output validation inside applyResponse still discards invalid responses.
  const candidateRevision = propose && output.disposition === 'accept' ? repo.pinCandidate(root,work,original.base,key) : undefined;
  const next = applyResponse(root, key, () => {
    if (!propose) {
      const blocked = ['blocked','unavailable'].includes(health.status);
      const dirty = repo.checkerChanges(work.cwd, attempt.candidateRevision) || repo.checkerChanges(baselineWork.cwd,attempt.baseRevision);
      const constrained = (blocked || dirty) && output.verdict === 'keep';
      const delivery = policy.classify(root, attempt.baseRevision, attempt.candidateRevision, contract?.hash);
      if ([work.cwd,baselineWork.cwd].some(cwd => repo.checkerBuildOutputs(cwd).length)) {
        delivery.mode = 'approval';
        delivery.reasons.push('The comparison generated .NET build outputs; review the source and live validation before delivery');
      }
      const verification = {baseRevision:attempt.baseRevision, candidateRevision:attempt.candidateRevision,
        events:citation ? review.packetById(root,citation.packetId).events : []};
      let evaluation;
      try {
        evaluation = acceptance.verify(contract, output.evaluation, verification);
      } catch (error) {
        delivery.mode = 'approval';
        delivery.reasons.push('Acceptance evidence requires review: ' + error.message);
      }
      delivery.evaluationHash = evaluation?.hash || null;
      if (!acceptance.automatic(contract, evaluation, verification)) {
        delivery.mode = 'approval';
        delivery.reasons.push('The frozen acceptance contract has no fully grounded automatic comparison');
      }
      return lifecycle.apply(root, state.id, state.revision, {kind:'verdict', ...experiment,
        delivery, ...(evaluation && {evaluation}),
        verdict:constrained ? 'simplify' : output.verdict,
        note:constrained ? (dirty ? 'The checker ended on files that differ from the submitted candidate.' :
          'Trusted baseline check: ' + health.notes.join(' ')) : output.note});
    }
    if (output.disposition !== 'accept') return lifecycle.apply(root, state.id, state.revision,
      {kind:'decision', disposition:output.disposition, mergeInto:output.mergeInto, ...experiment, note:output.note});
    const delivery = policy.classify(root, original.base, candidateRevision, contract?.hash);
    if (contract?.kind !== 'trusted-replay') {
      delivery.mode = 'approval';
      delivery.reasons.push('Custom or missing acceptance criteria require approval');
    }
    return lifecycle.apply(root, state.id, state.revision, {kind:'propose', baseRevision:original.base,
      branch:original.branch, candidateRevision, prediction:output.prediction, acceptance:contract, delivery, ...experiment, note:output.note});
  });
  repo.release(root, work);
  if (baselineWork) repo.release(root,baselineWork);
  return {job:stage, findingId:state.id, state:next};
}

async function land(root, state, context) {
  const attempt = state.attempts.at(-1);
  const waiting = reason => ({job:'waiting', findingId:state.id, reason});
  const current = policy.classify(root, attempt.baseRevision, attempt.candidateRevision, attempt.acceptance?.hash);
  current.evaluationHash = attempt.evaluation?.hash || null;
  if (!policy.sameBinding(attempt.delivery, current)) {
    const updated = lifecycle.apply(root, state.id, state.revision, {kind:'correction', note:'Delivery policy or frozen evaluation changed. The candidate requires a fresh review.'});
    return {job:'rebase', findingId:state.id, state:updated};
  }
  if ((current.mode === 'approval' || attempt.delivery.mode === 'approval') && !attempt.approval) return {job:'awaiting-approval', findingId:state.id, state};
  if (repo.branch(root) !== attempt.branch) return waiting('Waiting for the project branch used to prepare this attempt.');
  const head = repo.head(root);
  if (!repo.isAncestor(root, attempt.candidateRevision, head)) {
    if (head !== attempt.baseRevision) {
      if (attempt.approval) {
        if (repo.projectChanges(root)) return waiting('The project has local changes. Delivery will retry when the checkout is clean.');
        const next=lifecycle.apply(root,state.id,state.revision,{kind:'review-delivery',delivery:attempt.delivery,
          note:'The branch advanced after approval. Verify the approved patch integrated onto its current head.'});
        return require('./reconciliation').reconcile(root,next,attempt.approval.note,context,settings(root));
      }
      const updated = lifecycle.apply(root, state.id, state.revision,
        {kind:'correction', note:'The project branch advanced before delivery. Prepare and check against its current revision.'});
      return {job:'rebase', findingId:state.id, state:updated};
    }
    if (repo.projectChanges(root)) return waiting('The project has local changes. Delivery will retry when the checkout is clean.');
  }
  const updated = await controls.withDeliveryFence(root, context.generation, () => lifecycle.land(root, state.id, state.revision, () => {
    const latest = policy.classify(root, attempt.baseRevision, attempt.candidateRevision, attempt.acceptance?.hash);
    latest.evaluationHash = attempt.evaluation?.hash || null;
    if (!policy.sameBinding(attempt.delivery, latest)) throw new Error('Delivery policy changed during delivery');
    if (repo.branch(root) !== attempt.branch) throw new Error('Project branch changed during delivery.');
    const now = repo.head(root);
    if (!repo.isAncestor(root, attempt.candidateRevision, now)) {
      if (now !== attempt.baseRevision || repo.projectChanges(root)) throw new Error('Project changed during delivery.');
      repo.git(root, 'merge', '--ff-only', '--no-edit', attempt.candidateRevision);
    }
    return attempt.candidateRevision;
  }));
  return {job:'land', findingId:state.id, state:updated};
}

async function judgeWindow(root, state, config, key, context) {
  const job = {stage:'judge', findingId:state.id, ...state.pendingJudgment};
  const response = await evaluate(job,config.runner,jobFolder(root,key),{root,generation:context.generation,limits:config.limits,execution:config.execution});
  controls.assertActive(root,context.generation);
  const next = applyResponse(root, key, () => lifecycle.apply(root, state.id, state.revision, {
    kind:'judge', outcome:response.outcome, rationale:response.rationale, eventIds:response.eventIds,
    reviewer:config.runner ? 'project-runner' : JSON.parse(fs.readFileSync(path.join(jobFolder(root,key),'invocation.json'),'utf8')).harness+'-exec',
  }));
  return {job:'judge', findingId:state.id, state:next};
}

// A delivery waiting for a clean checkout has no deadline. It must not mask an
// evaluator retry that can proceed independently while the editor stays idle.
function earlierWait(current, next) {
  if (!current || (next.retryAt && (!current.retryAt || Date.parse(next.retryAt) < Date.parse(current.retryAt)))) return next;
  return current;
}

async function cycle(root, context) {
  const config = settings(root);
  const events = readReportEvents(root, {source:'development'});
  const states = lifecycle.list(root);
  const ids = new Set(states.map(f => f.id));
  for (const f of review.findingPage(root, {source:'development'}).items) {
    if (!ids.has(f.id) && !f.incomplete && review.isFinished(root, {id:f.packetIds[0]})) {
      states.push(lifecycle.open(root, f.id, {maxAttempts:config.maxAttempts ?? 3,maxTotalAttempts:config.maxTotalAttempts,...config.monitoring}));
    }
  }
  const ancestry = new Map();
  function isDescendant(base, seen) {
    const key = base + '/' + seen;
    if (!ancestry.has(key)) ancestry.set(key, repo.isAncestor(root, base, seen));
    return ancestry.get(key);
  }
  const checked = states.map(f => ['watching','satisfied','target-met','suspected-regression'].includes(f.status)
    ? lifecycle.observe(root, f.id, events, {isDescendant}) : f);
  const alerts = checked.filter(f => f.status === 'escalated').map(f => ({findingId:f.id, revision:f.revision, claim:f.claim}));
  // Store all escalations even while another finding needs an evaluator.
  writeJSON(path.join(folder(root), 'alerts.json'), alerts);
  // Old candidates and policy changes remain reviewable at their pinned SHA.
  // Reclassification never upgrades an old verdict to automatic permission.
  for (const state of checked.filter(item => ['approved','awaiting-approval'].includes(item.status))) {
    const attempt = state.attempts.at(-1);
    const current = policy.classify(root,attempt.baseRevision,attempt.candidateRevision,attempt.acceptance?.hash);
    current.evaluationHash = attempt.evaluation?.hash || null;
    if (!policy.sameBinding(attempt.delivery,current)) {
      current.mode = 'approval';
      current.reasons.push(attempt.delivery ? 'Delivery policy changed after the checker; review this exact candidate again' : 'Legacy candidate needs a host delivery review');
      const next = lifecycle.apply(root,state.id,state.revision,{kind:'review-delivery',delivery:current,note:current.reasons.at(-1)});
      return {job:'review-required',findingId:state.id,state:next};
    }
  }
  let waiting;
  for (const item of checked.filter(f => f.pendingJudgment)) {
    const key = item.id + '-' + item.pendingJudgment.requestRevision + '-judge';
    const result = await dispatch(root, key, item.id, () => judgeWindow(root, item, config, key, context), config);
    if (!['waiting','blocked'].includes(result.job)) return result;
    waiting = earlierWait(waiting, result);
  }
  for (const status of ['approved','proposed','open']) {
    for (const item of checked.filter(f => f.status === status)) {
      const result = await dispatch(root, item.id + '-' + item.revision, item.id,
        () => status === 'approved' ? land(root, item, context) : candidateStage(root, item, config, context), config);
      if (['waiting','blocked'].includes(result.job)) { waiting = earlierWait(waiting, result); continue; }
      return result;
    }
  }
  const queued = checked.find(f => !f.pendingJudgment && f.progress?.needed === 0);
  if (queued) return {job:'observe', findingId:queued.id};
  const {due} = review.evidence(root, events, config);
  if (due.ready) {
    const packet = review.prepare(root, events);
    const result = await dispatch(root, packet.id, undefined, () => intake(root, packet, config, context), config);
    if (!['waiting','blocked'].includes(result.job)) return result;
    waiting = earlierWait(waiting, result);
  }
  const pending = checked.find(item => item.status === 'awaiting-approval');
  return waiting || (pending ? {job:'awaiting-approval', findingId:pending.id, state:pending} : alerts.length ? {job:'escalated', alerts} : {job:'idle'});
}

async function tick(root, {generation} = {}) {
  const context = controls.snapshot(root);
  if (generation !== undefined) {
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid Evolution stage generation');
    if (generation !== context.generation) return {job:'cancelled',reason:'The scheduled stage belongs to a revoked generation'};
  }
  if (context.paused) return {job:'paused'};
  return withModeLock(root, 'evolution', 'evolution', async () => {
    const file = path.join(folder(root), 'last-run.json');
    try {
      controls.assertActive(root, context.generation);
      const result = await cycle(root, context);
      writeJSON(file, {at:new Date().toISOString(), job:result.job, jobId:result.jobId, findingId:result.findingId,
        packetId:result.packetId, findings:result.findings, reason:result.reason});
      return result;
    } catch (error) {
      if (error.code === 'EVOLUTION_CANCELLED') {
        writeJSON(file,{at:new Date().toISOString(),job:'cancelled',reason:error.message});
        return {job:'cancelled',reason:error.message};
      }
      writeJSON(file, {at:new Date().toISOString(), error:error.message});
      throw error;
    }
  });
}
async function decide(root, id, options, kind) {
  const context = controls.snapshot(root);
  if (options.generation !== undefined) controls.assertActive(root,options.generation);
  if (kind==='approve') controls.assertActive(root, context.generation);
  const state = lifecycle.get(root, id), attempt = state.attempts.at(-1);
  if (typeof options.note !== 'string' || !options.note.trim() || options.note.length > 8000) throw new Error('Supply a nonempty review note of at most 8000 characters');
  if (!Number.isSafeInteger(options.revision) || state.revision !== options.revision) throw new Error('Stale finding revision. Reload the finding and retry.');
  if (!attempt || options.candidate !== attempt.candidateRevision) throw new Error('Candidate differs from the reviewed candidate');
  if (kind==='reject-delivery') {
    if (!attempt.delivery) throw new Error('Legacy candidate needs a host delivery review. Run gdli-evolve tick first.');
    const next=lifecycle.apply(root,state.id,state.revision,{kind,note:options.note,baseRevision:attempt.baseRevision,
      candidateRevision:attempt.candidateRevision,policyHash:attempt.delivery.policyHash,
      acceptanceHash:attempt.delivery.acceptanceHash,evaluationHash:attempt.delivery.evaluationHash});
    return {job:'rejected-delivery',findingId:state.id,state:next};
  }
  if (repo.branch(root) !== attempt.branch) throw new Error('The project branch changed. Switch to the proposal’s original branch before approval.');
  const delivery = policy.classify(root, attempt.baseRevision, attempt.candidateRevision, attempt.acceptance?.hash);
  delivery.evaluationHash = attempt.evaluation?.hash || null;
  if (!policy.sameBinding(attempt.delivery, delivery)) throw new Error('Delivery policy or evaluation changed. Request a fresh check before approval.');
  if (repo.head(root) !== attempt.baseRevision && !repo.isAncestor(root,attempt.candidateRevision,repo.head(root))) {
    return require('./reconciliation').reconcile(root,state,options.note,context,settings(root));
  }
  controls.assertActive(root,context.generation);
  const next = lifecycle.apply(root, state.id, state.revision, {kind, note:options.note,
    baseRevision:attempt.baseRevision, candidateRevision:attempt.candidateRevision,
    policyHash:delivery.policyHash, acceptanceHash:delivery.acceptanceHash, evaluationHash:delivery.evaluationHash});
  return kind === 'approve' ? land(root, next, context) : {job:'rejected-delivery', findingId:state.id, state:next};
}
// Serialize deliveries initiated from multiple tabs. Long verification never
// holds the cancellation/delivery fence; stop can revoke it immediately.
const approve = (root, id, options) => withModeLock(root,'approval','evolution',()=>decide(root,id,options,'approve'));
const reject = (root, id, options) => decide(root, id, options, 'reject-delivery');
// Recover a saved request interrupted after approval was journaled. A queue
// receipt authorizes only the same patch (or its verified Git integration).
const resumeApproval = (root,id,options) => withModeLock(root,'approval','evolution',()=>{
  controls.assertActive(root,options.generation);
  const state=lifecycle.get(root,id), attempt=state.attempts.at(-1);
  if (state.status!=='approved' || attempt.approval?.note!==options.note ||
      ![attempt.candidateRevision,attempt.reconciliation?.candidateRevision].includes(options.candidate)) {
    throw new Error('The saved approval no longer matches this proposal. Review its current status.');
  }
  return land(root,state,{generation:options.generation});
});
async function retry(root,id,{revision,note}) {
  return withModeLock(root,'evolution','evolution',()=>{
    if (typeof note!=='string' || !note.trim() || note.length>8000) throw new Error('Supply a nonempty retry note of at most 8000 characters');
    if (/^E-[a-f0-9-]{36}$/.test(id)) {
      const packet=review.packetById(root,id);
      if (packet.source!=='development' || review.isFinished(root,packet)) throw new Error('Retry requires an unfinished development investigation packet');
      const file=path.join(jobFolder(root,id),'retry.json');
      if (!fs.existsSync(file)) throw new Error('This investigation has no operational retry blocker');
      const previous=JSON.parse(fs.readFileSync(file,'utf8'));
      const recoveryId=randomUUID();
      writeJSON(path.join(folder(root),'recovery',recoveryId+'.json'),{schema:1,at:new Date().toISOString(),packetId:id,note:note.trim(),previous});
      fs.rmSync(file,{force:true});
      return {job:'retry-ready',packetId:id,recoveryId};
    }
    const state=lifecycle.get(root,id);
    if (!Number.isSafeInteger(revision) || state.revision!==revision) throw new Error('Stale finding revision. Reload the finding and retry.');
    const next=lifecycle.apply(root,state.id,state.revision,{kind:'operational-retry',note});
    const jobs=path.join(folder(root),'jobs');
    if (fs.existsSync(jobs)) for (const entry of fs.readdirSync(jobs,{withFileTypes:true})) {
      if (entry.isDirectory() && entry.name.startsWith(state.id+'-')) fs.rmSync(path.join(jobs,entry.name,'retry.json'),{force:true});
    }
    return {job:'retry-ready',findingId:state.id,state:next};
  });
}
module.exports = {tick, folder, approve, reject, retry, resumeApproval};
