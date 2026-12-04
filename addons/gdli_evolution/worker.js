const fs = require('node:fs');
const path = require('node:path');
const review = require('../godot_agent_cli/cli/src/trace-review');
const {buildReport} = require('../godot_agent_cli/cli/src/trace-report');
const {readReportEvents} = require('../godot_agent_cli/cli/src/trace-store');
const {checkHealth} = require('../godot_agent_cli/cli/src/trace-health');
const {withModeLock} = require('../godot_agent_cli/cli/src/processes');
const lifecycle = require('./lifecycle');
const repo = require('./git');
const {evaluate, writeJSON} = require('./evaluator');
const {preserve} = require('./experiments');

const folder = root => path.join(root, '.gdli', 'evolution');
function settings(root) {
  const file = path.join(folder(root), 'config.json');
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  for (const key of ['minBursts', 'minThreads', 'maxAttempts']) {
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key] < 1)) throw new Error('Invalid ' + key);
  }
  if (config.runner && (typeof config.runner.command !== 'string' || !config.runner.command ||
      (config.runner.args !== undefined && (!Array.isArray(config.runner.args) || !config.runner.args.every(a => typeof a === 'string'))))) {
    throw new Error('runner requires a command and optional string arguments.');
  }
  return config;
}

function evidencePacket(root, id, burstIds) {
  const packet = review.packetById(root, id);
  const report = buildReport(packet.events, {source:packet.source, groups:packet.bursts, limit:30,
    ...(burstIds && {only:burstIds, expand:burstIds, rows:10})});
  return {id:packet.id, summary:report.summary, patterns:report.patterns, bursts:report.bursts};
}
const jobFolder = (root, key) => path.join(folder(root), 'jobs', key);
function runStage(root, job, key, config) {
  const request = {...job, projectRoot:root,
    gdli:path.join(root, 'addons', 'godot_agent_cli', 'cli', 'bin', 'gdli.js')};
  return evaluate(request, config.runner, jobFolder(root, key));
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
function dispatch(root, key, findingId, run) {
  const file = path.join(jobFolder(root, key), 'retry.json');
  const retry = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
  if (retry && Date.now() < retry.after) {
    return {job:'waiting', findingId, retryAt:new Date(retry.after).toISOString(), reason:retry.reason};
  }
  try {
    const result = run();
    if (retry) fs.rmSync(file, {force:true});
    return result;
  } catch (error) {
    if (error.code === 'STALE_REVISION') return {job:'superseded', findingId};
    const failures = (retry?.failures || 0) + 1;
    const delay = Math.min(30, 2 ** Math.min(failures, 5)) * 60_000;
    writeJSON(file, {failures, after:Date.now() + delay, reason:error.message});
    throw error;
  }
}

function intake(root, packet, config) {
  const key = packet.id;
  const existing = review.findingPage(root, {source:'development'}).items.map(f => ({id:f.id, claim:f.claim}));
  const output = runStage(root, {stage:'investigate', cwd:root, packet:evidencePacket(root, key), existing}, key, config);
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

function candidateStage(root, state, config) {
  const propose = state.status === 'open';
  const stage = propose ? 'propose' : 'check';
  const key = state.id + '-' + state.revision + '-' + stage;
  const attempt = state.attempts.at(-1);
  const currentBranch = repo.branch(root);
  if (propose && !currentBranch) return {job:'waiting', findingId:state.id, reason:'The installed checkout is on a detached HEAD.'};
  const origin = path.join(jobFolder(root, key), 'origin.json');
  if (!fs.existsSync(origin)) writeJSON(origin, {base:propose ? repo.head(root) : attempt.candidateRevision, branch:currentBranch});
  const original = JSON.parse(fs.readFileSync(origin, 'utf8'));
  const work = repo.checkout(root, key, original.base);
  const finding = review.finding(root, state.id);
  const prior = state.attempts.map(a => ({baseRevision:a.baseRevision, candidateRevision:a.candidateRevision,
    prediction:a.prediction, baseline:a.baseline, status:a.status, verdict:a.verdict, lastWindow:a.verifications.at(-1)}));
  const health = propose ? undefined : checkHealth(work.cwd, attempt.baseRevision);
  const output = runStage(root, {stage, findingId:state.id, finding, attempt, attempts:prior,
    corrections:lifecycle.history(root, state.id).filter(entry => entry.kind === 'correction'),
    health,
    packet:evidencePacket(root, finding.packetId, finding.burstIds), cwd:work.cwd,
    baseRevision:propose ? original.base : attempt.baseRevision,
    candidateRevision:propose ? undefined : attempt.candidateRevision}, key, config);
  const citation = preserve(root, work.cwd, key);
  const experiment = citation ? {experiment:citation} : {};
  const next = applyResponse(root, key, () => {
    if (!propose) {
      const blocked = ['blocked','unavailable'].includes(health.status);
      const dirty = repo.head(work.cwd) !== attempt.candidateRevision ||
        Boolean(repo.git(work.cwd, 'diff', '--name-only', attempt.candidateRevision, '--', '.'));
      const constrained = (blocked || dirty) && output.verdict === 'keep';
      return lifecycle.apply(root, state.id, state.revision, {kind:'verdict', ...experiment,
        verdict:constrained ? 'simplify' : output.verdict,
        note:constrained ? (dirty ? 'The checker ended on files that differ from the submitted candidate.' :
          'Trusted baseline check: ' + health.notes.join(' ')) : output.note});
    }
    if (output.disposition !== 'accept') return lifecycle.apply(root, state.id, state.revision,
      {kind:'decision', disposition:output.disposition, mergeInto:output.mergeInto, ...experiment, note:output.note});
    const candidateRevision = repo.pinCandidate(root, work, original.base, key);
    return lifecycle.apply(root, state.id, state.revision, {kind:'propose', baseRevision:original.base,
      branch:original.branch, candidateRevision, prediction:output.prediction, ...experiment, note:output.note});
  });
  repo.release(root, work);
  return {job:stage, findingId:state.id, state:next};
}

function land(root, state) {
  const attempt = state.attempts.at(-1);
  const waiting = reason => ({job:'waiting', findingId:state.id, reason});
  if (repo.branch(root) !== attempt.branch) return waiting('Waiting for the project branch used to prepare this attempt.');
  const head = repo.head(root);
  if (!repo.isAncestor(root, attempt.candidateRevision, head)) {
    if (head !== attempt.baseRevision) {
      const updated = lifecycle.apply(root, state.id, state.revision,
        {kind:'correction', note:'The project branch advanced before delivery. Prepare and check against its current revision.'});
      return {job:'rebase', findingId:state.id, state:updated};
    }
    if (repo.projectChanges(root)) return waiting('The project has local changes. Delivery will retry when the checkout is clean.');
  }
  const updated = lifecycle.land(root, state.id, state.revision, () => {
    if (repo.branch(root) !== attempt.branch) throw new Error('Project branch changed during delivery.');
    const now = repo.head(root);
    if (!repo.isAncestor(root, attempt.candidateRevision, now)) {
      if (now !== attempt.baseRevision || repo.projectChanges(root)) throw new Error('Project changed during delivery.');
      repo.git(root, 'merge', '--ff-only', '--no-edit', attempt.candidateRevision);
    }
    return attempt.candidateRevision;
  });
  return {job:'land', findingId:state.id, state:updated};
}

function judgeWindow(root, state, config, key) {
  const job = {stage:'judge', findingId:state.id, ...state.pendingJudgment};
  const response = evaluate(job, config.runner, jobFolder(root, key));
  const next = applyResponse(root, key, () => lifecycle.apply(root, state.id, state.revision, {
    kind:'judge', outcome:response.outcome, rationale:response.rationale, eventIds:response.eventIds,
    reviewer:config.runner ? 'project-runner' : 'codex-exec',
  }));
  return {job:'judge', findingId:state.id, state:next};
}

// A delivery waiting for a clean checkout has no deadline. It must not mask an
// evaluator retry that can proceed independently while the editor stays idle.
function earlierWait(current, next) {
  if (!current || (next.retryAt && (!current.retryAt || Date.parse(next.retryAt) < Date.parse(current.retryAt)))) return next;
  return current;
}

function cycle(root) {
  const config = settings(root);
  const events = readReportEvents(root, {source:'development'});
  const states = lifecycle.list(root);
  const ids = new Set(states.map(f => f.id));
  for (const f of review.findingPage(root, {source:'development'}).items) {
    if (!ids.has(f.id) && !f.incomplete && review.isFinished(root, {id:f.packetIds[0]})) {
      states.push(lifecycle.open(root, f.id, {maxAttempts:config.maxAttempts ?? 3}));
    }
  }
  const ancestry = new Map();
  function isDescendant(base, seen) {
    const key = base + '/' + seen;
    if (!ancestry.has(key)) ancestry.set(key, repo.isAncestor(root, base, seen));
    return ancestry.get(key);
  }
  const checked = states.map(f => ['watching','satisfied'].includes(f.status)
    ? lifecycle.observe(root, f.id, events, {isDescendant}) : f);
  const alerts = checked.filter(f => f.status === 'escalated').map(f => ({findingId:f.id, revision:f.revision, claim:f.claim}));
  // Store all escalations even while another finding needs an evaluator.
  writeJSON(path.join(folder(root), 'alerts.json'), alerts);
  let waiting;
  for (const item of checked.filter(f => f.pendingJudgment)) {
    const key = item.id + '-' + item.pendingJudgment.requestRevision + '-judge';
    const result = dispatch(root, key, item.id, () => judgeWindow(root, item, config, key));
    if (result.job !== 'waiting') return result;
    waiting = earlierWait(waiting, result);
  }
  for (const status of ['approved','proposed','open']) {
    for (const item of checked.filter(f => f.status === status)) {
      const result = dispatch(root, item.id + '-' + item.revision, item.id,
        () => status === 'approved' ? land(root, item) : candidateStage(root, item, config));
      if (result.job === 'waiting') { waiting = earlierWait(waiting, result); continue; }
      return result;
    }
  }
  const queued = checked.find(f => !f.pendingJudgment && f.progress?.needed === 0);
  if (queued) return {job:'observe', findingId:queued.id};
  const {due} = review.evidence(root, events, config);
  if (due.ready) {
    const packet = review.prepare(root, events);
    const result = dispatch(root, packet.id, undefined, () => intake(root, packet, config));
    if (result.job !== 'waiting') return result;
    waiting = earlierWait(waiting, result);
  }
  return waiting || (alerts.length ? {job:'escalated', alerts} : {job:'idle'});
}

async function tick(root) {
  return withModeLock(root, 'evolution', 'evolution', () => {
    const file = path.join(folder(root), 'last-run.json');
    try {
      const result = cycle(root);
      writeJSON(file, {at:new Date().toISOString(), job:result.job, findingId:result.findingId, reason:result.reason});
      return result;
    } catch (error) {
      writeJSON(file, {at:new Date().toISOString(), error:error.message});
      throw error;
    }
  });
}
module.exports = {tick, folder};
