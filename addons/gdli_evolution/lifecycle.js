const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const review = require('../godot_agent_cli/cli/src/trace-review');
const {publish} = require('../godot_agent_cli/cli/src/trace-archive');
const {resolveAlias} = require('../godot_agent_cli/cli/src/trace-alias');
const {withFindingLock} = require('../godot_agent_cli/cli/src/trace-finding-lock');
const {SHA, fullRevision, validatePrediction, comparable, chronological, classify, summarize, baseline} = require('./predictions');
const flexible = require('./flexible-prediction');
const acceptance = require('./acceptance');

const ID = /^F-[a-f0-9-]{36}$/;
const store = root => path.join(root, '.gdli', 'evolution', 'findings');
const slot = revision => String(revision).padStart(8, '0') + '.json';
const now = () => new Date().toISOString();

function claim(root, id) {
  const finding = review.finding(root, id);
  if (finding.warnings?.length) throw new Error('Repair incomplete finding history before evolving ' + finding.id);
  return finding;
}

function text(value, label = 'note') {
  if (typeof value !== 'string' || !value.trim() || value.length > 8000) throw new Error('Supply a nonempty ' + label + ' of at most 8000 characters');
  return value.trim();
}

function files(dir) {
  try { return fs.readdirSync(dir).sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function history(root, id) {
  if (!ID.test(id)) id = claim(root, id).id;
  const dir = path.join(store(root), id);
  return files(dir).filter(name => /^\d{8}\.json$/.test(name)).map((name, i) => {
    const entry = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    if (slot(i) !== name || entry.revision !== i || entry.schema !== 1 || !Number.isFinite(Date.parse(entry.at))) {
      throw new Error('Invalid evolution history for ' + id + ' at ' + name);
    }
    return entry;
  });
}

function append(root, id, revision, entry) {
  if (revision > 99999999) throw new Error('Evolution revision limit reached');
  const row = {...entry, schema:1, revision, at:now()};
  if (!publish(path.join(store(root), id, slot(revision)), row)) throw stale();
  return row;
}

function stale() { return Object.assign(new Error('Stale finding revision. Reload the finding and retry.'), {code:'STALE_REVISION'}); }
function retryStatus(state) {
  const proposals=state.attempts.filter(a => !a.reconciliation);
  return proposals.length >= state.maxTotalAttempts ||
    proposals.filter(a => a.cycle === state.cycle).length >= state.maxAttempts ? 'escalated' : 'open';
}

function recordVerification(state, attempt, result) {
  attempt.verifications.push(result);
  if (result.outcome === 'insufficient') return;
  if (result.monitoringPolicy === 1) {
    if (result.outcome === 'checker-error') {
      attempt.status = state.status = 'evaluation-error';
      return;
    }
    if (result.passed) {
      attempt.failedWindows = 0;
      delete attempt.firstFailureAt;
      attempt.status = state.status = result.metric ? 'target-met' : 'satisfied';
      attempt.benefit = result.assessment || 'observational-only';
      return;
    }
    const at = Date.parse(result.through || result.observedAt);
    if (!attempt.failedWindows) {
      attempt.failedWindows = 1;
      attempt.firstFailureAt = Number.isFinite(at) ? at : 0;
    } else if (Number.isFinite(at) && at - attempt.firstFailureAt >= state.monitoring.confirmationCooldownMs) {
      attempt.failedWindows++;
    }
    if (attempt.failedWindows < state.monitoring.confirmFailures) {
      attempt.status = state.status = 'suspected-regression';
    } else {
      attempt.status = 'confirmed-regression';
      state.status = retryStatus(state);
    }
    return;
  }
  // Preserve recorded interpretations in older journals. New observations use
  // the explicit monitoring policy above even for an older delivered attempt.
  if (result.passed) {
    attempt.status = state.status = 'satisfied';
  } else if (state.status === 'satisfied') {
    attempt.status = result.outcome === 'checker-error' ? 'checker-error' : 'regressed';
    state.cycle++;
    state.status = 'open';
  } else {
    attempt.status = result.outcome === 'checker-error' ? 'checker-error' : 'missed';
    state.status = retryStatus(state);
  }
}

// Historical measures and verdicts are read exactly as recorded. A future
// evaluator can add rules without changing what an older window concluded.
function replay(entries) {
  if (!entries.length) throw new Error('Finding has not been opened for evolution');
  const first = entries[0];
  if (first.kind !== 'opened') throw new Error('Evolution journal is missing its opening record');
  const state = {id:first.id, claim:first.claim, packetId:first.packetId, burstIds:first.burstIds,
    maxAttempts:first.maxAttempts, maxTotalAttempts:first.maxTotalAttempts || first.maxAttempts * 3,
    monitoring:first.monitoring || {confirmFailures:2,confirmationCooldownMs:60000},
    traceRevision:first.traceRevision, status:first.status, cycle:1, revision:0, attempts:[]};
  const seen = new Set(), prior = new Map();
  let window;
  for (const e of entries.slice(1)) {
    state.revision = e.revision;
    const attempt = state.attempts.at(-1);
    switch (e.kind) {
      case 'propose':
      case 'reconciled-proposal':
        if (e.kind === 'reconciled-proposal') state.attempts.at(-1).status='superseded';
        seen.clear();
        prior.clear();
        window = undefined;
        state.attempts.push({number:state.attempts.length + 1, cycle:state.cycle, status:'proposed',
          baseRevision:e.baseRevision, candidateRevision:e.candidateRevision, ...(e.branch && {branch:e.branch}),
          ...(e.experiment && {proposalExperiment:e.experiment}),
          ...(e.acceptance && {acceptance:e.acceptance}),
          ...(e.delivery && {delivery:e.delivery}),
          ...(e.reconciliation && {reconciliation:e.reconciliation}),
          prediction:e.prediction, baseline:e.baseline, note:e.note, proposedAt:e.at, verifications:[]});
        state.status = 'proposed';
        delete state.progress;
        break;
      case 'reconciliation-blocked':
        attempt.integration={at:e.at,note:e.note,...(e.experiment && {experiment:e.experiment})};
        break;
      case 'verdict':
        attempt.verdict = e.verdict;
        attempt.reviewNote = e.note;
        if (e.experiment) attempt.reviewExperiment = e.experiment;
        if (e.baselineExperiment) attempt.baselineExperiment = e.baselineExperiment;
        if (e.delivery) attempt.delivery = e.delivery;
        if (e.evaluation) attempt.evaluation = e.evaluation;
        if (e.verdict === 'keep') {
          const automatic = attempt.delivery?.mode === 'automatic' && attempt.delivery.acceptanceHash === attempt.acceptance?.hash &&
            attempt.delivery.evaluationHash === attempt.evaluation?.hash && attempt.evaluation?.grounded === true && attempt.acceptance?.kind === 'trusted-replay';
          attempt.status = state.status = automatic ? 'approved' : 'awaiting-approval';
        } else {
          attempt.status = e.verdict;
          state.status = retryStatus(state);
        }
        break;
      case 'review-delivery':
        attempt.delivery = e.delivery;
        delete attempt.approval;
        attempt.status = state.status = 'awaiting-approval';
        break;
      case 'approve':
        attempt.approval = {at:e.at,revision:e.revision,...e.binding,note:e.note};
        attempt.status = state.status = 'approved';
        break;
      case 'reject-delivery':
        attempt.rejection = {at:e.at,revision:e.revision,...e.binding,note:e.note};
        attempt.status = state.status = 'rejected-delivery';
        break;
      case 'drift':
        attempt.status = state.status = 'drifted';
        attempt.drift = {at:e.at,observedRevision:e.observedRevision,eventId:e.eventId,note:e.note};
        delete state.progress;
        break;
      case 'landingIntent':
        attempt.landingIntent = e.at;
        break;
      case 'land':
        attempt.status = state.status = 'watching';
        attempt.projectRevision = e.projectRevision;
        attempt.landedAt = e.landedAt;
        state.progress = {samples:0, adverse:0, needed:attempt.prediction.minSamples};
        if (attempt.prediction.evaluator === flexible.evaluator) window = {rows:[], start:0, next:attempt.prediction.minSamples};
        break;
      case 'captured':
        for (const row of e.samples) { seen.add(row.id); window.rows.push(row); }
        break;
      case 'judgeRequest':
        state.pendingJudgment = {attempt:attempt.number, requestRevision:e.revision, window:e.window, from:e.from, end:e.end, rubric:attempt.prediction.rubric,
          ...(attempt.prediction.statement && {statement:attempt.prediction.statement}),
          events:window.rows.slice(e.from,e.end).sort(chronological), baseline:attempt.baseline, ...(e.staticResult && {staticResult:e.staticResult})};
        break;
      case 'judgment':
        delete state.pendingJudgment;
        recordVerification(state, attempt, e.result);
        if (e.result.outcome !== 'insufficient') window.start = e.result.end;
        window.next = e.result.end + attempt.prediction.minSamples;
        if (!['watching','satisfied','target-met','suspected-regression'].includes(state.status)) delete state.progress;
        break;
      case 'evidence':
        for (const sample of e.samples) {
          seen.add(sample.id);
          const previous = prior.get(sample.scope);
          if (sample.scope && (!previous || chronological(previous, sample) < 0)) prior.set(sample.scope, sample);
        }
        for (const verification of e.verifications) recordVerification(state, attempt, verification);
        if (['watching','satisfied','target-met','suspected-regression'].includes(state.status)) state.progress = e.progress;
        else delete state.progress;
        break;
      case 'decision':
        state.status = {reject:'rejected', defer:'deferred', merge:'merged'}[e.disposition];
        if (e.mergeInto) state.mergeInto = e.mergeInto;
        state.decision = {disposition:e.disposition, note:e.note, ...(e.experiment && {experiment:e.experiment})};
        break;
      case 'operational-retry':
        // Audit the explicit retry without changing evidence, delivery authority,
        // acceptance criteria, pending judgment identity or attempt budgets.
        break;
      case 'correction':
      case 'reopen':
        if (e.traceRevision !== undefined) state.traceRevision = e.traceRevision;
        // A maintainer correction changes the claim, so it needs newly frozen
        // criteria. Automatic rebases carry no traceRevision and retain them.
        if (e.kind === 'reopen' || e.traceRevision !== undefined) {
          state.cycle++;
          if (e.kind === 'reopen' && e.maxTotalAttempts) state.maxTotalAttempts = e.maxTotalAttempts;
        }
        if (attempt && ['proposed','approved','awaiting-approval','watching','satisfied','target-met','suspected-regression','drifted','evaluation-error'].includes(state.status)) attempt.status = 'superseded';
        state.status = retryStatus(state);
        delete state.progress;
        delete state.pendingJudgment;
        delete state.mergeInto;
        delete state.decision;
        break;
      default: throw new Error('Unknown evolution entry ' + e.kind);
    }
  }
  if (window && ['watching','satisfied','target-met','suspected-regression'].includes(state.status)) {
    state.progress = {samples:Math.min(window.rows.length - window.start, state.attempts.at(-1).prediction.maxEvents),
      needed:Math.max(0, window.next - window.rows.length), collected:window.rows.length};
  }
  return {state, seen, prior, window};
}

function initialStatus(finding) {
  const last = finding.revisions.filter(r => r.kind !== 'verification').at(-1);
  if (last?.kind === 'guardrail') return {keep:'deferred', reject:'rejected'}[last.verdict] || 'open';
  if (last?.kind === 'decision') return {reject:'rejected', defer:'deferred', merge:'merged'}[last.disposition] || 'open';
  return 'open';
}

function open(root, id, {maxAttempts = 3, maxTotalAttempts = maxAttempts * 3, confirmFailures = 2, confirmationCooldownMs = 60000} = {}) {
  id = claim(root, id).id;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('maxAttempts must be a positive integer');
  if (!Number.isSafeInteger(maxTotalAttempts) || maxTotalAttempts < maxAttempts ||
      !Number.isSafeInteger(confirmFailures) || confirmFailures < 2 || confirmFailures > 10 ||
      !Number.isSafeInteger(confirmationCooldownMs) || confirmationCooldownMs < 0 || confirmationCooldownMs > 86400000) throw new Error('Invalid evolution monitoring limits');
  return withFindingLock(root, id, () => {
    const finding = claim(root, id);
    if (!history(root, id).length) append(root, id, 0, {kind:'opened', id,
      claim:finding.claim, packetId:finding.packetId, burstIds:finding.burstIds, maxAttempts, maxTotalAttempts,
      monitoring:{confirmFailures,confirmationCooldownMs},
      traceRevision:finding.nextRevision - 1, status:initialStatus(finding)});
    return sync(root, id, finding).state;
  });
}

// The Git update and journal live on different storage. A durable intent before
// a fast-forward lets the next process recover a landing even after a crash.
function landedOnBranch(root, attempt) {
  const branch = attempt.branch || 'HEAD';
  return spawnSync('git', ['merge-base', '--is-ancestor', attempt.candidateRevision, branch],
    {cwd:root, stdio:'ignore', windowsHide:true}).status === 0;
}

function sync(root, id, finding = claim(root, id)) {
  const entries = history(root, id);
  let view = replay(entries);
  const latest = view.state.attempts.at(-1);
  if (['approved','awaiting-approval'].includes(view.state.status) && latest.landingIntent && landedOnBranch(root, latest)) {
    entries.push(append(root, id, entries.length, {kind:'land', projectRevision:latest.candidateRevision, landedAt:latest.landingIntent}));
    view = replay(entries);
  }
  for (let i = view.state.traceRevision; i < finding.revisions.length; i++) {
    const correction = finding.revisions[i];
    if (correction.kind === 'correction') entries.push(append(root, id, entries.length,
      {kind:'correction', traceRevision:i + 1, note:correction.note, sourceAt:correction.at}));
  }
  return entries.length === view.state.revision + 1 ? view : replay(entries);
}

function get(root, id) {
  if (!ID.test(id)) id = claim(root, id).id;
  return withFindingLock(root, id, () => sync(root, id).state);
}

function list(root) { return files(store(root)).filter(id => ID.test(id)).map(id => get(root, id)); }

function expectStatus(state, allowed) {
  if (!allowed.includes(state.status)) throw new Error('Cannot perform this action while finding is ' + state.status);
}

function comparison(root, state, prediction, baseRevision) {
  if (prediction.evaluator === flexible.evaluator) {
    let rows, source = {source:'packet', packetId:state.packetId};
    for (const a of [...state.attempts].reverse()) {
      const last = a.verifications.at(-1);
      if (a.prediction.evaluator !== flexible.evaluator || last?.outcome !== 'fail') continue;
      // A narrower prior selector cannot establish the baseline for a wider one.
      if ((a.prediction.target && a.prediction.target !== prediction.target) || (a.prediction.verbs.length &&
          (!prediction.verbs.length || prediction.verbs.some(v => !a.prediction.verbs.includes(v)))) ||
          (prediction.includeCommands && !a.prediction.includeCommands)) continue;
      const old = history(root,state.id).filter(e => e.kind === 'captured' && e.attempt === a.number).flatMap(e => e.samples);
      const matched = old.slice(last.from,last.end).map(e => flexible.project(e,prediction)).filter(Boolean);
      if (matched.length) {
        rows = matched;
        source = {source:'verification',attempt:a.number,window:last.window};
        break;
      }
    }
    rows ??= review.packetById(root,state.packetId).events.filter(e => !e.projectRevision || e.projectRevision === baseRevision)
      .map(e => flexible.project(e,prediction)).filter(Boolean);
    const events = rows.sort(chronological).slice(-prediction.maxEvents);
    return {...source, baseRevision, samples:rows.length, unversioned:rows.filter(e => !e.projectRevision).length, events};
  }
  for (const attempt of [...state.attempts].reverse()) {
    const window = attempt.verifications.at(-1);
    const prior = attempt.prediction;
    if (!window || window.passed || prior.evaluator !== prediction.evaluator || prior.verb !== prediction.verb ||
        prior.metric !== prediction.metric || (prior.target && prior.target !== prediction.target)) continue;
    const samples = history(root, state.id).filter(e => e.kind === 'evidence' && e.attempt === attempt.number)
      .flatMap(e => e.samples).slice((window.window - 1) * prior.minSamples, window.window * prior.minSamples)
      .filter(s => !prediction.target || s.target === prediction.target);
    if (samples.length) return {...summarize(samples, prediction.metric), source:'verification',
      attempt:attempt.number, window:window.window, baseRevision, unversioned:0,
      observedRevisions:[...new Set(samples.map(s => s.projectRevision))]};
  }
  return baseline(review.packetById(root, state.packetId), prediction, baseRevision);
}

function experiment(root, citation) {
  if (citation === undefined || citation === null) return {};
  if (!citation || typeof citation.packetId !== 'string' || !Array.isArray(citation.burstIds) || !citation.burstIds.length) {
    throw new Error('An experiment citation requires a packetId and one or more burstIds');
  }
  const packet = review.packetById(root, citation.packetId);
  if (packet.source !== 'experiment') throw new Error('Cite an experiment packet from the project archive');
  const known = packet.bursts.map(b => b.id);
  const burstIds = [...new Set(citation.burstIds.map(id => resolveAlias(id, known, 'burst in experiment packet')))];
  return {experiment:{packetId:packet.id, burstIds}};
}

function delivery(input, attempt, evaluation = attempt.evaluation) {
  if (input === undefined) return undefined;
  if (!input || input.schema !== 1 || !['automatic','approval'].includes(input.mode) ||
      !/^[a-f0-9]{64}$/.test(input.policyHash || '') || input.baseRevision !== attempt.baseRevision ||
      input.candidateRevision !== attempt.candidateRevision || (input.acceptanceHash ?? null) !== (attempt.acceptance?.hash || null) ||
      (input.evaluationHash ?? null) !== (evaluation?.hash || null) || !Array.isArray(input.reasons) ||
      input.reasons.some(r => typeof r !== 'string' || r.length > 8000) || !Array.isArray(input.files)) {
    throw new Error('Delivery classification must bind the exact candidate, policy, acceptance and evaluation');
  }
  return JSON.parse(JSON.stringify({...input,acceptanceHash:input.acceptanceHash ?? null,evaluationHash:input.evaluationHash ?? null}));
}
function bindingFor(attempt) {
  if (!attempt.delivery) throw new Error('Legacy candidate needs a fresh host delivery review before approval');
  return {baseRevision:attempt.baseRevision,candidateRevision:attempt.candidateRevision,policyHash:attempt.delivery.policyHash,
    acceptanceHash:attempt.delivery.acceptanceHash,evaluationHash:attempt.delivery.evaluationHash};
}
function boundAction(attempt,action) {
  const binding = bindingFor(attempt), supplied = action.binding || action;
  if (Object.keys(binding).some(k => supplied[k] !== binding[k])) throw new Error('Approval is stale: candidate, policy, acceptance or evaluation changed');
  return binding;
}

function change(root, state, action) {
  if (!action || typeof action !== 'object') throw new Error('Supply an evolution action');
  if (action.kind === 'judge') {
    const request = state.pendingJudgment;
    if (!request) throw new Error('No pending evidence judgment');
    const result = flexible.judgment(action,request.events);
    return {kind:'judgment', attempt:request.attempt, result:{...result, window:request.window, from:request.from, end:request.end,
      samples:request.events.length, passed:result.outcome === 'insufficient' ? null : result.outcome === 'pass',
      monitoringPolicy:1, observedAt:request.events.at(-1)?.at,
      evaluator:flexible.evaluator, method:'agent', reviewer:text(action.reviewer || 'agent','reviewer'),
      ...(request.staticResult && {staticResult:request.staticResult})}};
  }
  const note = text(action.note);
  switch (action.kind) {
    case 'reconciled-proposal': {
      expectStatus(state,['awaiting-approval']);
      const previous=state.attempts.at(-1);
      const binding=boundAction(previous,action);
      const proposed=change(root,{...state,status:'open'},{...action,kind:'propose',
        baseRevision:action.newBaseRevision,candidateRevision:action.newCandidateRevision,
        prediction:previous.prediction,acceptance:previous.acceptance});
      return {...proposed,kind:'reconciled-proposal',reconciliation:{...binding,
        originalAttempt:previous.number,reviewNote:text(action.reviewNote,'original approval note')}};
    }
    case 'reconciliation-blocked':
      expectStatus(state,['awaiting-approval']);
      return {kind:'reconciliation-blocked',note,...experiment(root,action.experiment)};
    case 'propose': {
      expectStatus(state, ['open']);
      const baseRevision = fullRevision(action.baseRevision);
      const candidateRevision = fullRevision(action.candidateRevision);
      if (baseRevision === candidateRevision) throw new Error('Candidate must differ from its baseline');
      const branch = action.branch;
      if (branch !== undefined && (typeof branch !== 'string' || !branch.startsWith('refs/heads/') ||
          spawnSync('git', ['check-ref-format',branch], {cwd:root, windowsHide:true}).status !== 0)) throw new Error('Invalid candidate branch');
      const prediction = validatePrediction(action.prediction);
      const frozen = action.acceptance ? acceptance.contract(action.acceptance) : null;
      if (frozen && (frozen.findingId !== state.id || frozen.cycle !== state.cycle ||
          acceptance.load(root,state)?.hash !== frozen.hash)) throw new Error('Proposal must use the host-frozen acceptance for this finding cycle');
      const proposed = {baseRevision,candidateRevision,...(frozen && {acceptance:frozen})};
      const classified = delivery(action.delivery,proposed);
      return {kind:'propose', disposition:'accept', note, baseRevision, candidateRevision, ...(branch && {branch}), prediction,
        ...(frozen && {acceptance:frozen}), ...(classified && {delivery:classified}),
        baseline:comparison(root, state, prediction, baseRevision), ...experiment(root, action.experiment)};
    }
    case 'decision': {
      expectStatus(state, ['open','deferred']);
      if (!['reject','defer','merge'].includes(action.disposition)) throw new Error('Choose reject, defer, merge, or propose a candidate');
      const decision = {kind:'decision', disposition:action.disposition, note, ...experiment(root, action.experiment)};
      if (action.disposition === 'merge') {
        decision.mergeInto = claim(root, action.mergeInto).id;
        if (decision.mergeInto === state.id) throw new Error('Cannot merge a finding into itself');
      }
      return decision;
    }
    case 'verdict': {
      expectStatus(state, ['proposed']);
      if (!['keep','simplify','reject'].includes(action.verdict)) throw new Error('Choose keep, simplify or reject');
      const attempt = state.attempts.at(-1);
      const citation = experiment(root,action.experiment);
      const baselineExperiment = experiment(root,action.baselineExperiment).experiment;
      const events = [...(citation.experiment ? review.packetById(root,citation.experiment.packetId).events : []),
        ...(baselineExperiment ? review.packetById(root,baselineExperiment.packetId).events : [])];
      const evaluation = action.evaluation ? acceptance.verify(attempt.acceptance,action.evaluation,
        {baseRevision:attempt.baseRevision,candidateRevision:attempt.candidateRevision,events}) : undefined;
      const classified = delivery(action.delivery || attempt.delivery,attempt,evaluation);
      return {kind:'verdict', verdict:action.verdict, note, ...citation,
        ...(baselineExperiment && {baselineExperiment}),
        ...(evaluation && {evaluation}),...(classified && {delivery:classified})};
    }
    case 'review-delivery': {
      expectStatus(state,['approved','awaiting-approval']);
      const classified = delivery(action.delivery,state.attempts.at(-1));
      if (!classified) throw new Error('Supply a fresh host delivery classification');
      return {kind:'review-delivery',note,delivery:classified};
    }
    case 'approve':
    case 'reject-delivery':
      expectStatus(state,['awaiting-approval']);
      return {kind:action.kind,note,binding:boundAction(state.attempts.at(-1),action)};
    case 'operational-retry':
      expectStatus(state,['open','proposed','approved','awaiting-approval','watching','satisfied','target-met','suspected-regression']);
      return {kind:'operational-retry',note};
    case 'reopen':
      expectStatus(state, ['deferred','rejected','rejected-delivery','merged','escalated','satisfied','target-met','drifted','evaluation-error']);
      return {kind:'reopen', note, ...(state.attempts.filter(a=>!a.reconciliation).length >= state.maxTotalAttempts && {maxTotalAttempts:state.maxTotalAttempts + state.maxAttempts})};
    case 'correction': return {kind:'correction', note};
    default: throw new Error('Unknown evolution action ' + action.kind);
  }
}

function apply(root, id, expectedRevision, action) {
  if (!ID.test(id)) id = claim(root, id).id;
  return withFindingLock(root, id, () => {
    const {state} = sync(root, id);
    if (state.revision !== expectedRevision) throw stale();
    append(root, id, state.revision + 1, change(root, state, action));
    return replay(history(root, id)).state;
  });
}

function land(root, id, expectedRevision, deliverSync) {
  if (!ID.test(id)) id = claim(root, id).id;
  return withFindingLock(root, id, () => {
    let {state} = sync(root, id);
    if (state.revision !== expectedRevision) throw stale();
    expectStatus(state, ['approved']);
    const attempt = state.attempts.at(-1);
    const bound = bindingFor(attempt);
    const human = attempt.approval && Object.keys(bound).every(k => attempt.approval[k] === bound[k]);
    const automatic = attempt.delivery.mode === 'automatic' && attempt.evaluation?.grounded === true &&
      attempt.acceptance?.kind === 'trusted-replay' && attempt.acceptance.hash === bound.acceptanceHash && attempt.evaluation.hash === bound.evaluationHash;
    if (!human && !automatic) throw new Error('Candidate requires explicit approval of its current delivery evidence');
    if (!attempt.landingIntent) {
      append(root, id, state.revision + 1, {kind:'landingIntent'});
      state = replay(history(root, id)).state;
    }
    const projectRevision = fullRevision(deliverSync(state));
    if (projectRevision !== attempt.candidateRevision) throw new Error('Delivered revision differs from the reviewed candidate');
    append(root, id, state.revision + 1, {kind:'land', projectRevision, landedAt:state.attempts.at(-1).landingIntent});
    return replay(history(root, id)).state;
  });
}

function windowCheck(root, id, view, samples) {
  const {state, window} = view;
  const attempt = state.attempts.at(-1), rule = attempt.prediction;
  let revision = state.revision;
  if (samples.length) {
    append(root,id,++revision,{kind:'captured',attempt:attempt.number,samples});
    for (const row of samples) window.rows.push(row);
  }
  if (!state.pendingJudgment && window.rows.length >= window.next) {
    // minSamples is a wake threshold. Consume the complete ready cohort up to
    // the cap, then retain older context after insufficient votes when it fits.
    const previousEnd = window.next - rule.minSamples;
    const end = Math.min(window.rows.length, previousEnd + rule.maxEvents);
    const from = Math.max(window.start,end - rule.maxEvents);
    const events = window.rows.slice(from,end).sort(chronological);
    const header = {window:attempt.verifications.length + 1, from, end};
    let result;
    if (rule.script) {
      try { result = flexible.check(rule,events,attempt.baseline); }
      catch (error) {
        result = {outcome:'checker-error', rationale:'Prediction script failed: ' + String(error.message).slice(0,1000), eventIds:[]};
      }
    }
    if (rule.rubric && (!result || result.outcome === 'pass')) {
      append(root,id,++revision,{kind:'judgeRequest',attempt:attempt.number,...header,...(result && {staticResult:result})});
    } else {
      append(root,id,++revision,{kind:'judgment',attempt:attempt.number,result:{...header,...result, evaluator:rule.evaluator,
        method:'script',samples:events.length,monitoringPolicy:1,observedAt:events.at(-1)?.at,
        passed:result.outcome === 'insufficient' ? null : result.outcome === 'pass'}});
    }
  }
  return revision === state.revision ? state : replay(history(root,id)).state;
}

function observe(root, id, events, {isDescendant = () => false} = {}) {
  if (!ID.test(id)) id = claim(root, id).id;
  return withFindingLock(root, id, () => {
    const view = sync(root,id);
    const {state, seen, prior} = view;
    if (!['watching','satisfied','target-met','suspected-regression'].includes(state.status)) return state;
    const attempt = state.attempts.at(-1);
    const {prediction, projectRevision} = attempt;
    const scripted = prediction.evaluator === flexible.evaluator;
    if (!scripted && prediction.evaluator !== 'gdli-outcomes-v1') throw new Error('Unsupported stored prediction evaluator');
    const versions = new Map([[projectRevision, true]]);
    const eligible = [];
    for (const event of events) {
      if (seen.has(event.id) || !SHA.test(event.projectRevision || '') || Date.parse(event.at) < Date.parse(attempt.landedAt)) continue;
      const sample = scripted ? flexible.project(event,prediction) : comparable(event, prediction);
      if (!sample) continue;
      if (!versions.has(sample.projectRevision)) versions.set(sample.projectRevision, isDescendant(projectRevision, sample.projectRevision) === true);
      if (sample.projectRevision !== projectRevision && versions.get(sample.projectRevision)) {
        append(root,id,state.revision + 1,{kind:'drift',attempt:attempt.number,observedRevision:sample.projectRevision,eventId:sample.id,
          note:'Later project code changed. These observations cannot be attributed to the delivered candidate; rebaseline explicitly.'});
        return replay(history(root,id)).state;
      }
      if (sample.projectRevision === projectRevision) {
        eligible.push(sample);
        seen.add(sample.id);
      }
    }
    if (scripted) return windowCheck(root,id,view,eligible.sort(chronological));
    if (!eligible.length) return state;
    const samples = [], verifications = [];
    let {adverse, samples:count} = state.progress;
    for (const sample of eligible.sort(chronological)) {
      sample.adverse = classify(sample, prediction.metric, prior);
      if (sample.scope && (!prior.has(sample.scope) || chronological(prior.get(sample.scope), sample) < 0)) prior.set(sample.scope, sample);
      samples.push(sample);
      count++;
      if (sample.adverse) adverse++;
      if (count < prediction.minSamples) continue;
      const rate = adverse / count, passed = rate <= prediction.maxRate;
      const measured = attempt.baseline.samples > 0 && Number.isFinite(attempt.baseline.rate);
      const assessment = !measured ? 'unmeasured-baseline' : rate < attempt.baseline.rate ? 'lower-observed-rate' :
        rate > attempt.baseline.rate ? 'higher-observed-rate' : 'unchanged-observed-rate';
      verifications.push({window:attempt.verifications.length + verifications.length + 1, metric:prediction.metric,
        samples:count, adverse, rate, passed,targetMet:passed,assessment,monitoringPolicy:1,
        lastEventId:sample.id, through:sample.at});
      count = 0;
      adverse = 0;
      if (!passed) break;
    }
    append(root, id, state.revision + 1, {kind:'evidence', attempt:attempt.number, samples, verifications,
      progress:{samples:count, adverse, needed:prediction.minSamples - count}});
    return replay(history(root, id)).state;
  });
}

module.exports = {open, get, list, history, replay, apply, land, observe};
