const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {esc, url, timeLabel} = require('./trace-dashboard-ui');
const reviewContext = require('./trace-dashboard-context');

const ID = /^F-[a-f0-9-]{36}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const labels = {
  'awaiting-approval':'Awaiting approval', watching:'Awaiting evidence',
  'suspected-regression':'Suspected regression', regressed:'Regression observed', missed:'Prediction missed',
  'confirmed-regression':'Confirmed regression', 'rejected-delivery':'Candidate rejected',
  drifted:'Revision drift', 'target-met':'Target met', satisfied:'Prediction met',
  proposed:'Under review', approved:'Ready for delivery', rejected:'Rejected', superseded:'Superseded',
  open:'Investigation open', escalated:'Needs attention', deferred:'Deferred', merged:'Merged',
  'checker-error':'Evaluation error', 'evaluation-error':'Evaluation error', simplify:'Changes requested',
};
const addon = root => path.join(root, 'addons', 'gdli_evolution');
const folder = root => path.join(root, '.gdli', 'evolution');
const label = status => labels[status] || status || 'Unknown';

// Reading the dashboard must never recover a landing or mutate finding history.
function readEvolutionHistory(root) {
  const view = {installed:fs.existsSync(path.join(addon(root), 'lifecycle.js')), findings:[], pending:[], changes:[], warnings:[]};
  const dir = path.join(folder(root), 'findings');
  let ids;
  try { ids = fs.readdirSync(dir).filter(id => ID.test(id)).sort(); }
  catch (error) {
    if (error.code !== 'ENOENT') view.warnings.push('Unable to read Evolution findings: ' + error.message);
    ids = [];
  }
  if (!view.installed) {
    if (ids.length) view.warnings.push('Evolution is not installed. Reinstall the matching add-on to inspect its saved history.');
    return view;
  }
  if (!ids.length) return view;
  let lifecycle;
  try {
    // Only the installed controller is loaded, never a candidate or worktree.
    lifecycle = require(path.join(addon(root), 'lifecycle.js'));
    if (typeof lifecycle.replay !== 'function') throw new Error('Install the matching GDLI Evolution add-on to read its history.');
  } catch (error) { view.warnings.push(error.message); return view; }
  for (const id of ids) {
    try {
      const history = lifecycle.history(root, id);
      const state = lifecycle.replay(history).state;
      // Evolution has its own journal, separate from the original trace review.
      // Keep its recorded explanations available even after a finding reopens.
      state.decisionHistory = history.filter(entry =>
        ['decision','propose','reconciled-proposal','reconciliation-blocked','verdict','approve','reject-delivery','reopen','correction'].includes(entry.kind))
        .map(({kind, disposition, verdict, at, note, mergeInto, experiment}) =>
          ({kind, disposition, verdict, at, note, mergeInto, experiment}));
      view.findings.push(state);
      const attempt = state.attempts.at(-1);
      if (state.status === 'awaiting-approval' && attempt) view.pending.push({state, attempt});
      for (const attempt of state.attempts) {
        if (attempt.landedAt && SHA.test(attempt.projectRevision || '')) view.changes.push({state, attempt});
      }
    } catch (error) { view.warnings.push(id + ': ' + error.message); }
  }
  view.changes.sort((a, b) => Date.parse(b.attempt.landedAt) - Date.parse(a.attempt.landedAt));
  return view;
}

function readEvolution(root) {
  const view = readEvolutionHistory(root);
  view.requests=[];
  const requestsFile=path.join(addon(root),'delivery-requests.js');
  try { if (fs.existsSync(requestsFile)) view.requests=require(requestsFile).list(root); }
  catch (error) { view.warnings.push('Unable to read saved delivery requests: '+error.message); }
  for (const state of view.findings) state.deliveryRequest=view.requests.findLast(request=>request.findingId===state.id &&
    [state.attempts.at(-1)?.candidateRevision,state.attempts.at(-1)?.reconciliation?.candidateRevision].includes(request.candidate));
  view.progress = require('./trace-evolution-progress').readProgress(root, view.findings);
  return view;
}

function statusSummary(root) {
  const view = readEvolution(root);
  const pending = view.pending.filter(({state})=>!['queued','verifying'].includes(state.deliveryRequest?.status)).map(({state, attempt}) => ({id:state.id, revision:state.revision,
    candidateRevision:attempt.candidateRevision, claim:state.claim}));
  return {installed:view.installed, pendingCount:pending.length, pending, warnings:view.warnings};
}

function remoteBase(remote) {
  if (typeof remote !== 'string' || /[\r\n\0]/.test(remote)) return null;
  let input = remote.trim();
  const scp = input.match(/^git@([^/:]+):(.+)$/);
  if (scp) input = 'ssh://git@' + scp[1] + '/' + scp[2];
  let parsed;
  try { parsed = new URL(input); } catch { return null; }
  if (!['https:', 'ssh:'].includes(parsed.protocol) || parsed.password || parsed.search || parsed.hash ||
    (parsed.port && !['22','443'].includes(parsed.port))) return null;
  const hosts = {'github.com':'/commit/', 'gitlab.com':'/-/commit/', 'bitbucket.org':'/commits/', 'codeberg.org':'/commit/'};
  const suffix = hosts[parsed.hostname];
  if (!suffix) return null;
  const parts = parsed.pathname.replace(/^\//, '').replace(/\.git\/?$/, '').replace(/\/$/, '').split('/');
  if (parts.length < 2 || parts.some(p => !/^[\w.-]+$/.test(p) || ['.','..'].includes(p))) return null;
  return 'https://' + parsed.hostname + '/' + parts.map(encodeURIComponent).join('/') + suffix;
}

function commitBase(root) {
  const result = spawnSync('git', ['config', '--get', 'remote.origin.url'],
    {cwd:root, encoding:'utf8', windowsHide:true, timeout:2000});
  return result.status === 0 ? remoteBase(result.stdout) : null;
}

function commit(revision, base, localDiff) {
  if (!SHA.test(revision || '')) return '<span class="muted">Commit unavailable</span>';
  return base ? `<a href="${esc(base + revision)}" target="_blank" rel="noopener noreferrer"><code>${esc(revision)}</code></a>` :
    localDiff ? `<a href="${esc(localDiff)}" title="View the exact local candidate diff"><code>${esc(revision)}</code></a>` : `<code>${esc(revision)}</code>`;
}

function command(text) { return `<pre class="evolution-command"><code>${esc(text)}</code></pre>`; }
function section(title, body) { return `<section class="panel evolution-section"><div class="section-head"><h2>${esc(title)}</h2></div>${body}</section>`; }
function settings(title, body) { return `<details class="panel evolution-settings"><summary>${esc(title)}</summary><div class="evolution-settings-body">${body}</div></details>`; }
function badge(status) { return `<span class="badge evolution-state" data-state="${esc(status)}">${esc(label(status))}</span>`; }
function findingLink(state, text = state.claim || state.id) { return `<a href="${esc(url('/finding', {id:state.id}))}">${esc(text)}</a>`; }
function diffLink(state, attempt) { return `<a href="${esc(url('/evolution/diff', {id:state.id, attempt:attempt.number}))}">Review exact diff</a>`; }

function pendingNotice(view) {
  const pending=view.pending.filter(({state})=>!['queued','verifying'].includes(state.deliveryRequest?.status));
  const saved=view.pending.length-pending.length;
  if (!view.pending.length) return '';
  return `<aside class="evolution-alert" role="status" data-evolution-notice><strong>${pending.length ? `${pending.length} Evolution ${pending.length === 1 ? 'proposal needs' : 'proposals need'} approval.` : 'Your decisions are saved.'}</strong> <span data-evolution-notice-detail>${saved ? `${saved} queued or being verified.` : 'Review the changes before delivery.'}</span> <a href="/evolution#proposals">Open proposals</a></aside>`;
}

function filesSummary(attempt) {
  const files = attempt.delivery?.files || [];
  if (!Array.isArray(files) || !files.length) return '<p class="meta">Open the exact diff to inspect changed files.</p>';
  return `<details><summary>${files.length} changed ${files.length === 1 ? 'file' : 'files'}</summary><ul>${files.map(file => `<li><code>${esc(typeof file === 'string' ? file : file.path || file.file || 'Unknown path')}</code></li>`).join('')}</ul></details>`;
}

function concise(value, limit = 300, sentences) {
  let text = typeof value === 'string' ? value.trim().replace(/\s+/g,' ') : '';
  if (sentences) text = (text.match(/.+?(?:[.!?](?=\s|$)|$)/g) || [text]).slice(0,sentences).map(s=>s.trim()).join(' ');
  if (text.length <= limit) return text;
  const cut = text.lastIndexOf(' ',limit - 1);
  return text.slice(0,cut > limit / 2 ? cut : limit - 1).trimEnd() + '…';
}

function comparisonSummary(attempt) {
  const proof = attempt.evaluation, contract = attempt.acceptance;
  const checks = proof?.checks;
  const bound = proof && contract && proof.baseRevision === attempt.baseRevision && proof.candidateRevision === attempt.candidateRevision &&
    proof.acceptanceHash === contract.hash && Array.isArray(checks) && checks.length > 0 &&
    Array.isArray(contract.checks) && checks.length === contract.checks.length &&
    checks.every(c=>c && typeof c.id === 'string') && new Set(checks.map(c=>c.id)).size === checks.length &&
    checks.every(c=>contract.checks.some(expected=>expected?.id === c.id) &&
      ['pass','fail','insufficient'].includes(c.baseline?.outcome) && ['pass','fail','insufficient'].includes(c.candidate?.outcome));
  if (!bound) return '<p>No complete comparison is recorded for this exact candidate. Review the checker’s notes and evidence before approving.</p>';
  const passed = checks.filter(c=>c.candidate.outcome === 'pass' && !c.candidate.timedOut).length;
  const reproduced = checks.filter(c=>c.baseline.outcome === 'fail' && !c.baseline.timedOut && c.candidate.outcome === 'pass' && !c.candidate.timedOut).length;
  return `<p>${passed} of ${checks.length} candidate checks passed${reproduced ? `; ${reproduced} reproduced baseline ${reproduced === 1 ? 'failure was' : 'failures were'} resolved` : ''}.</p>
    <p class="meta">${proof.grounded === true ? 'Results verified against captured experiment calls.' : 'Reviewer-reported results; some evidence requires manual review.'}</p>`;
}

function approvalSummary(state, attempt) {
  const goal = concise(attempt.acceptance?.objective,360,2);
  const change = goal || concise(attempt.note,360,2) || 'No change description was recorded. Inspect the exact diff before approving.';
  const branch = typeof attempt.branch === 'string' && attempt.branch.startsWith('refs/heads/') ? attempt.branch.slice(11) : null;
  const files = Array.isArray(attempt.delivery?.files) ? attempt.delivery.files : [];
  const scope = files.length ? `${files.length} ${files.length === 1 ? 'file' : 'files'} in this candidate` : 'File scope is unavailable; inspect the exact diff';
  const review = {keep:'The independent reviewer recommends keeping this change.', simplify:'The independent reviewer requested changes.',
    reject:'The independent reviewer rejected this change.'}[attempt.verdict] || 'No independent verdict was recorded.';
  const paths = files.map(file=>typeof file === 'string' ? file : file?.path || file?.file).filter(file=>typeof file === 'string');
  const names = paths.slice(0,3).map(file=>`<code title="${esc(file)}">${esc(path.posix.basename(file))}</code>`).join(', ');
  return `<dl class="evolution-approval-summary" aria-label="Approval summary">
    <div><dt>The finding</dt><dd><p>${esc(concise(state.claim,300,2) || 'Open the finding to inspect its original claim.')}</p></dd></div>
    <div><dt>What we determined</dt><dd>${comparisonSummary(attempt)}<p class="meta">${esc(review)}</p></dd></div>
    <div><dt>What will change</dt><dd><p>${esc(change)}</p><p class="meta">${esc(scope)}${names ? ': ' + names + (paths.length > 3 ? ` + ${paths.length - 3} more` : '') : ''} · ${diffLink(state,attempt)}</p></dd></div>
    <div><dt>If you approve</dt><dd><p>Authorize this exact candidate for local delivery${branch ? ` to <strong>${esc(branch)}</strong>` : ''}. The host applies it when its branch and clean checkout still match, then monitors later development use.</p>
      <p class="meta">Delivery waits if the checkout has local changes. If this branch advanced, Git first merges the reviewed change in isolation and an agent verifies it before delivery. Conflicts or failed verification stay pending for review. A different branch or changed policy requires a fresh review.</p></dd></div>
  </dl>`;
}

function proposalNotes(attempt) {
  const parts = [['Proposal',attempt.note],['Independent review',attempt.reviewNote],['Full acceptance goal',attempt.acceptance?.objective]];
  return `<details class="evolution-proposal-notes"><summary>Full proposal and review notes</summary>${parts.map(([name,note])=>
    `<h4>${name}</h4><p class="review-text">${esc(note || 'No note was recorded.')}</p>`).join('')}
    ${[['Proposal experiment evidence',attempt.proposalExperiment?.packetId],['Review experiment evidence',attempt.reviewExperiment?.packetId]]
      .filter(([,id],i,rows)=>/^E-[a-f0-9-]{36}$/.test(id || '') && rows.findIndex(row=>row[1] === id) === i)
      .map(([label,id])=>`<p><a href="${esc(url('/packet',{id}))}">${label}</a></p>`).join('')}</details>`;
}

function proposal({state, attempt}, base) {
  const reasons = Array.isArray(attempt.delivery?.reasons) ? attempt.delivery.reasons : [];
  const valid = ID.test(state.id) && SHA.test(attempt.baseRevision || '') && SHA.test(attempt.candidateRevision || '') && Number.isSafeInteger(state.revision);
  const review = `git diff ${attempt.baseRevision} ${attempt.candidateRevision} --`;
  const approve = `gdli-evolve approve ${state.id} --revision ${state.revision} --candidate ${attempt.candidateRevision} --note "Reviewed this exact change"`;
  const request=state.deliveryRequest, saved=request && ['queued','verifying','delivered','completed'].includes(request.status);
  return `<article class="evolution-card" id="${esc(state.id)}"><div class="evolution-card-head"><h3>${findingLink(state,concise(state.claim,100))}</h3><span data-evolution-approval-label="${esc(state.id)}">${request && saved ? esc(request.status==='queued' ? 'Approval queued' : request.status==='verifying' ? 'Verifying saved approval' : request.message) : badge('awaiting-approval')}</span></div>
    ${approvalSummary(state,attempt)}
    ${reviewContext.controls(state.id,attempt.number)}
    ${attempt.integration ? `<p class="error">Integration needs attention: ${esc(attempt.integration.note)}</p>` : ''}
    ${attempt.reconciliation ? `<p class="meta">Integrated from the proposal you approved. <a href="${esc(url('/evolution/diff',{id:state.id,attempt:attempt.reconciliation.originalAttempt}))}">View the original reviewed diff</a></p>` : ''}
    <details class="evolution-candidate-details"><summary>Candidate details and review requirements</summary>
    <p>Candidate ${commit(attempt.candidateRevision, base, url('/evolution/diff',{id:state.id,attempt:attempt.number}))}</p>
    ${reasons.length ? `<ul class="evolution-reasons">${reasons.map(reason => `<li>${esc(reason)}</li>`).join('')}</ul>` : '<p>Human review is required before this candidate can land.</p>'}
    ${filesSummary(attempt)}<p>${diffLink(state, attempt)} · Base <code>${esc(attempt.baseRevision)}</code></p></details>
    ${proposalNotes(attempt)}
    ${valid ? `<details><summary>Terminal review and approval</summary>${command(review)}${command(approve)}</details>` : ''}
    ${valid ? `<form data-evolution-action data-id="${esc(state.id)}" data-revision="${state.revision}" data-candidate="${esc(attempt.candidateRevision)}">
      <label>Review note<input name="note" required maxlength="8000" placeholder="What you checked or why you rejected it"></label>
      <div class="evolution-actions"><button class="button primary" name="action" value="approve"${saved ? ' disabled' : ''}>Approve and deliver</button><button class="button secondary" name="action" value="reject"${saved ? ' disabled' : ''}>Reject candidate</button></div>
      <p role="status" data-evolution-result${request && !saved ? ' class="error"' : ''}>${esc(request?.message || '')}</p></form>` : '<p class="error">Invalid approval binding. Repair the finding history before approval.</p>'}</article>`;
}

function verificationText(attempt, state) {
  const latest = attempt.verifications?.at(-1);
  const messages = [];
  if (attempt.status === 'watching') messages.push('Delivered; waiting for comparable development use.');
  if (attempt.status === 'suspected-regression') messages.push('A failed window needs confirmation. No replacement is delivered on this signal alone.');
  if (attempt.status === 'drifted') messages.push('The project revision changed. Later activity cannot establish the effect of this patch alone.');
  if (attempt.drift?.observedRevision && SHA.test(attempt.drift.observedRevision)) messages.push('Observed revision: ' + attempt.drift.observedRevision + '.');
  if (attempt.status === 'evaluation-error') messages.push('The evaluation failed. This is not evidence of a project regression.');
  if (['target-met','satisfied'].includes(attempt.status)) messages.push('The recorded target was met; this does not by itself prove that the patch caused an improvement.');
  if (latest?.rationale) messages.push(latest.rationale);
  const assessments = {'lower-observed-rate':'The observed adverse-call rate is lower than the baseline.',
    'higher-observed-rate':'The observed adverse-call rate is higher than the baseline.',
    'unchanged-observed-rate':'The observed adverse-call rate is unchanged from the baseline.',
    'unmeasured-baseline':'No comparable baseline was measured.'};
  if (assessments[latest?.assessment]) messages.push(assessments[latest.assessment]);
  if (latest && typeof latest.samples === 'number') messages.push(`${latest.samples} samples${typeof latest.rate === 'number' ? '; ' + (latest.rate * 100).toFixed(1) + '% adverse calls' : ''}.`);
  if (attempt === state.attempts.at(-1) && state.progress) {
    messages.push(`${state.progress.samples || 0} samples in progress; ${state.progress.needed || 0} more required for the next check.`);
  }
  return messages.map(text => `<p class="meta">${esc(text)}</p>`).join('');
}

function allowances(root, view) {
  if (!view.installed) return '';
  const file = path.join(addon(root),'budgets.js');
  if (!fs.existsSync(file)) return '';
  try {
    const budgets = require(file);
    if (typeof budgets.saveLimits !== 'function') return settings('Evaluator allowances','<p>Update Evolution to edit evaluator allowances here.</p>');
    const {revision} = budgets.configuration(root), limits = budgets.limits(root);
    const fields = [
      ['maxJobsPerDay','Evaluator invocations per day',1,1,undefined],
      ['maxRuntimeMsPerDay','Evaluator runtime per day (minutes)',60000,0.01,undefined],
      ['evaluatorTimeoutMs','Runtime per invocation (minutes)',60000,0.01,20],
      ['maxOperationalFailures','Consecutive operational failures per job',1,1,undefined],
    ].map(([key,label,scale,step,max]) => {
      const unlimited = limits[key] === null;
      return `<div class="evolution-allowance-field"><label for="limit-${key}">${label}</label>
        <input id="limit-${key}" name="${key}" type="number" min="${1/scale}" step="${scale === 1 ? step : 'any'}"${max ? ` max="${max}"` : ''} data-scale="${scale}" value="${unlimited ? '' : limits[key]/scale}"${unlimited ? ' disabled' : ' required'}>
        <label><input type="checkbox" data-unlimited="${key}"${unlimited ? ' checked' : ''}> Unlimited</label></div>`;
    }).join('');
    return settings('Evaluator allowances', `<p>Daily usage resets at midnight UTC. Changes apply to future evaluator launches; running invocations keep their existing allowance.</p>
      <form data-evolution-limits data-revision="${revision}"><div class="evolution-allowance-fields">${fields}</div>
        <p class="meta">Unlimited runtime removes automatic timeouts. Stop still cancels active evaluators. Candidate attempt limits and delivery approval are separate.</p>
        <button class="button" type="submit">Save allowances</button><p role="status" data-evolution-limits-result></p></form>`);
  } catch (error) { return settings('Evaluator allowances',`<p class="error">${esc(error.message)}</p>`); }
}

function evolutionPage(root, view = readEvolution(root), progress) {
  const base = commitBase(root);
  let body = `<div class="page-head"><div><h1>Evolution</h1><p class="meta">Review waiting proposals and every change delivered by Evolution.</p></div></div>`;
  body += pendingNotice(view);
  body += progress?.details() || '';
  let configuration = require('./trace-dashboard-evaluator-settings').render(root)+allowances(root,view);
  if (!view.installed) body += '<p class="notice">GDLI Evolution is not installed in this project. Core playtesting and trace review remain available.</p>';
  if (view.warnings.length) body += section('History warnings', view.warnings.map(w => `<p class="error">${esc(w)}</p>`).join(''));
  const policyFile = path.join(addon(root), 'policy.js');
  if (fs.existsSync(policyFile)) {
    try {
      const policy = require(policyFile).readPolicy(root);
      configuration += `<details class="panel evolution-settings evolution-policy"><summary>Delivery policy: ${policy.mode === 'review' ? 'approval for every candidate' : 'automatic within configured scope'}</summary>
        <p>Changes outside this scope and changes to protected controller or execution policy files require approval.</p>
        <ul>${policy.automaticPaths.map(file => `<li><code>${esc(file)}</code></li>`).join('')}</ul></details>`;
    } catch (error) { configuration += `<p class="error">Delivery policy needs attention: ${esc(error.message)}</p>`; }
  }
  body += `<div id="proposals">${section('Proposals', view.pending.map(row => proposal(row, base)).join('') || '<p class="empty">No proposals are waiting for approval.</p>')}</div>`;
  const changes = view.changes.map(({state, attempt}) => `<article class="evolution-card"><div class="evolution-card-head"><h3>${findingLink(state,concise(state.claim,150))}</h3>${badge(attempt.status)}</div>
    ${reviewContext.controls(state.id,attempt.number)}
    <p>${timeLabel(attempt.landedAt)} · Attempt ${esc(attempt.number)} · ${attempt.approval ? 'Human approved' : 'Automatic delivery'}</p>
    <p>Delivered commit ${commit(attempt.projectRevision, base, url('/evolution/diff',{id:state.id,attempt:attempt.number}))}</p><p>${diffLink(state, attempt)}${SHA.test(attempt.baseRevision || '') && SHA.test(attempt.projectRevision || '') && attempt.baseRevision !== attempt.projectRevision ?
      ` · <a href="${esc(url('/benchmarks/new',{mode:'compare',baseline:attempt.baseRevision,candidate:attempt.projectRevision}))}">Compare revisions</a>` : ''}</p>${filesSummary(attempt)}
    ${verificationText(attempt, state)}<details><summary>Inspect delivered commit in terminal</summary>${command('git show ' + attempt.projectRevision + ' --')}</details>
    <details><summary>Recorded prediction</summary><pre>${esc(JSON.stringify(attempt.prediction, null, 2))}</pre></details></article>`).join('');
  body += section('Delivered changes', '<p class="meta">Commits are delivered locally. A remote commit link works after that commit has been pushed. Use the git command to inspect local commits.</p>' +
    (changes || '<p class="empty">Evolution has not delivered any changes.</p>'));
  const active = view.findings.filter(f => !['awaiting-approval','watching','satisfied','target-met','suspected-regression','drifted'].includes(f.status));
  if (!progress) body += section('Other findings', active.map(state => `<p id="${esc(state.id)}">${findingLink(state)} · ${badge(state.status)}</p>`).join('') || '<p class="empty">No other findings.</p>');
  body += configuration;
  return {title:'Evolution', body};
}

function diffPage(root, q) {
  if (!ID.test(q.id || '') || !/^[1-9]\d*$/.test(q.attempt || '')) throw Object.assign(new Error('Select a valid finding and attempt.'), {statusCode:400});
  const state = readEvolution(root).findings.find(f => f.id === q.id);
  const attempt = state?.attempts.find(a => a.number === Number(q.attempt));
  if (!attempt || !SHA.test(attempt.baseRevision || '') || !SHA.test(attempt.candidateRevision || '')) {
    throw Object.assign(new Error('This candidate is unavailable. Reload Evolution history.'), {statusCode:404});
  }
  const args = ['diff', '--no-ext-diff', '--no-textconv', attempt.baseRevision, attempt.candidateRevision, '--'];
  const result = spawnSync('git', args, {cwd:root, encoding:'utf8', windowsHide:true, timeout:3000, maxBuffer:1024 * 1024});
  const patch = result.status === 0 ? result.stdout : null;
  return {title:'Evolution diff', body:`<p class="breadcrumbs"><a href="/evolution">Evolution</a> / Candidate diff</p>
    <h1>Review exact candidate</h1><p>${findingLink(state)} · Attempt ${attempt.number}</p>
    <p>Base <code>${esc(attempt.baseRevision)}</code><br>Candidate <code>${esc(attempt.candidateRevision)}</code></p>
    ${patch !== null ? `<pre class="evolution-diff">${esc(patch || 'No changes.')}</pre>` : '<p class="notice">The patch is unavailable or exceeds the dashboard display limit. Inspect it locally with the command below.</p>'}
    ${command('git diff --no-ext-diff --no-textconv ' + attempt.baseRevision + ' ' + attempt.candidateRevision + ' --')}
    <p><a href="${esc('/evolution#' + state.id)}">Return to the proposal and approval controls</a></p>`};
}

async function action(root, body) {
  if (!body || !['approve','reject'].includes(body.action) || !ID.test(body.id || '') ||
      !Number.isSafeInteger(body.revision) || body.revision < 0 || !SHA.test(body.candidate || '') ||
      typeof body.note !== 'string' || !body.note.trim() || body.note.length > 8000) {
    throw Object.assign(new Error('Supply an exact finding revision, candidate and review note.'), {statusCode:400});
  }
  const file = path.join(addon(root), 'worker.js');
  if (!fs.existsSync(file)) throw Object.assign(new Error('Install the matching GDLI Evolution add-on.'), {statusCode:409});
  const requestsFile=path.join(addon(root),'delivery-requests.js');
  if (fs.existsSync(requestsFile)) {
    try { return {job:'decision-saved',request:await require(requestsFile).enqueue(root,{...body,note:body.note.trim()})}; }
    catch (error) { throw Object.assign(new Error(error.message),{statusCode:409}); }
  }
  const worker = require(file);
  if (typeof worker[body.action] !== 'function') throw Object.assign(new Error('Update GDLI Evolution to use proposal approvals.'), {statusCode:409});
  try { return await worker[body.action](root, body.id, {revision:body.revision, candidate:body.candidate, note:body.note.trim()}); }
  catch (error) { throw Object.assign(new Error(error.message), {statusCode:409}); }
}

async function resumeRequests(root) {
  const file=path.join(addon(root),'delivery-requests.js');
  if (fs.existsSync(file)) await require(file).start(root);
}

async function saveAllowances(root, input) {
  const file = path.join(addon(root),'budgets.js');
  if (!fs.existsSync(file)) throw Object.assign(new Error('Install GDLI Evolution to edit evaluator allowances.'),{statusCode:409});
  const budgets = require(file);
  if (typeof budgets.saveLimits !== 'function') throw Object.assign(new Error('Update GDLI Evolution to edit evaluator allowances.'),{statusCode:409});
  return budgets.saveLimits(root,input);
}

module.exports = {readEvolution, statusSummary, remoteBase, pendingNotice, evolutionPage, diffPage, action, saveAllowances, resumeRequests};
