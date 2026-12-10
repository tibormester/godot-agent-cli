const jobs = require('../benchmark/jobs');
const {esc, url, timeLabel} = require('./trace-dashboard-ui');

const modes = {verify:'Verify a case', compare:'Compare commits', agent:'Compare agent runs'};
const sides = {baseline:'Baseline', candidate:'Candidate'};
const activeStatuses = new Set(['queued', 'running']);
const statuses = {queued:'Queued', running:'Running', completed:'Completed', failed:'Failed', cancelled:'Cancelled', interrupted:'Interrupted'};
const artifactLabels = {grader:'Grader output', graderErrors:'Grader errors', import:'Godot import output', importErrors:'Godot import errors',
  repair:'Repair patch', agent:'Agent trace', agentErrors:'Agent errors', readiness:'Tool readiness'};

function link(route, q, label, css = '') {
  return `<a${css ? ` class="${css}"` : ''} href="${esc(url(route, q))}">${esc(label)}</a>`;
}

function header(tab, button = '') {
  const runs = tab === 'runs';
  return `<div class="page-head"><h1>Benchmarks</h1>${button}</div><nav class="tabs" aria-label="Benchmarks">
    <a href="/benchmarks"${runs ? ' aria-current="page"' : ''}>Runs</a>
    <a href="/benchmarks/cases"${runs ? '' : ' aria-current="page"'}>Cases</a></nav>`;
}

function section(title, content, id = '') {
  return `<section class="panel benchmark-panel"${id ? ` id="${id}"` : ''}><div class="section-head"><h2>${esc(title)}</h2></div>${content}</section>`;
}

function table(columns, rows, empty, attributes = '') {
  if (!rows.length) return `<p class="empty" ${attributes}>${esc(empty)}</p>`;
  const cells = rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('');
  return `<div class="table-scroll" ${attributes}><table class="data-table"><thead><tr>${columns.map(column => `<th scope="col">${esc(column)}</th>`).join('')}</tr></thead><tbody>${cells}</tbody></table></div>`;
}

function statusLabel(run) {
  if (run.cancellationRequested && activeStatuses.has(run.status)) return 'Cancelling';
  if (run.status === 'completed' && run.plan?.mode === 'verify') return run.passed ? 'Case verified' : 'Verification failed';
  return statuses[run.status] || run.status || 'Unknown';
}

function evidence(value) {
  if (!value) return '—';
  if (/^[EF]-[a-f0-9-]{36}$/.test(value)) return link(value.startsWith('E-') ? '/packet' : '/finding', {id:value}, value);
  return esc(value);
}

function runsPage(root) {
  const rows = jobs.listRuns(root).map(run => [
    link('/benchmarks/run', {id:run.id}, run.plan?.case?.title || run.id),
    esc(modes[run.plan?.mode] || run.plan?.mode || '—'), esc(statusLabel(run)),
    ...Object.keys(sides).map(side => formatPasses(summarizeSide(run, side))), timeLabel(run.createdAt),
  ]);
  return {title:'Benchmarks',body:header('runs', link('/benchmarks/new', {}, 'New run', 'button primary')) +
    section('Run history', table(['Case', 'Mode', 'Status', 'Baseline passes', 'Candidate passes', 'Started'], rows, 'No benchmark runs yet.'))};
}

function input(name, label, value = '', props = '', description = '') {
  return `<label>${esc(label)}<input name="${name}" value="${esc(value)}" ${props}>${description ? `<span class="meta">${esc(description)}</span>` : ''}</label>`;
}

function area(name, label, value, rows, description = '', code = false) {
  return `<label>${esc(label)}<textarea name="${name}" rows="${rows}"${code ? ' class="benchmark-code" spellcheck="false"' : ''}>${esc(value)}</textarea>${description ? `<span class="meta">${esc(description)}</span>` : ''}</label>`;
}

function select(name, label, choices, selected) {
  return `<label>${esc(label)}<select name="${name}">${Object.entries(choices).map(([value, caption]) =>
    `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(caption)}</option>`).join('')}</select></label>`;
}

function format(value, fallback) { return JSON.stringify(value ?? fallback, null, 2); }

function caseForm(item, editing, saved) {
  const grader = item.grader || {};
  const isNode = grader.kind === 'node';
  const advanced = Boolean(Object.keys(item.prompts || {}).length || item.repairPaths?.length || item.evidence);
  return `<form class="benchmark-form" data-benchmark-action="save-case">
    <div class="benchmark-fields">
    ${input('title', 'Case name', item.title, 'required maxlength="180"')}
    ${input('id', 'Case ID', item.id, `required maxlength="64" pattern="[a-z0-9]+(?:-[a-z0-9]+)*"${editing ? ' readonly' : ''}`, 'Use lowercase words or numbers joined with hyphens.')}
    ${input('projectRef', 'Starting project ref', item.projectRef || 'HEAD', 'required')}
    ${input('fixedRef', 'Known-fixed ref', item.fixedRef, '', 'Required to verify a recorded bug.')}
    </div>
    ${area('prompt', 'Initial prompt', item.prompt || '', 4, 'Describe the symptom for the repair agent. Keep the solution in the grader.')}
    <fieldset><legend>Grader</legend>
      <div class="benchmark-fields">${select('kind', 'Type', {gdli:'GDLI command', node:'Node script from Git'}, isNode ? 'node' : 'gdli')}
      ${input('exitCode', 'Passing exit code', grader.exitCode ?? 0, 'type="number" min="0" max="255" step="1" required')}</div>
      <div class="benchmark-fields" data-benchmark-grader="node"${isNode ? '' : ' hidden'}>
        ${input('graderPath', 'Script path', grader.path, 'data-required', 'Path relative to the project.')}
        ${input('graderRef', 'Script ref', grader.ref, 'placeholder="HEAD"')}
      </div>
      ${area('args', 'Arguments', format(grader.args, []), 3, 'Enter a JSON array of argument strings.', true)}
      <div data-benchmark-grader="gdli"${isNode ? ' hidden' : ''}>
        ${area('assertions', 'JSON response assertions', format(grader.assertions, []), 3, 'For example [{"path":"data.ok","equals":true}].', true)}
      </div>
    </fieldset>
    <details${advanced ? ' open' : ''}><summary>Prompt variants, repair paths, and evidence</summary>
      ${area('prompts', 'Named prompt variants', format(item.prompts, {}), 4, 'Enter a JSON object. Each value can be text or a Git file such as {"ref":"main","path":"prompts/repair.md"}.', true)}
      ${area('repairPaths', 'Repair paths', format(item.repairPaths, ['.']), 3, 'Enter a JSON array of project-relative files or directories. Use "." for the project root.', true)}
      ${input('evidence', 'Evidence', item.evidence, '', 'Add a finding or evidence packet ID.')}
    </details>
    <div class="benchmark-actions"><button type="submit" class="button primary">Save case</button>
      ${editing ? link('/benchmarks/new', {case:item.id}, 'Configure run', 'button') : ''}
      <span role="status" data-benchmark-message>${saved ? 'Case saved.' : ''}</span></div>
  </form>`;
}

function casesPage(root, q) {
  const items = jobs.listCases(root);
  const selected = q.id ? jobs.getCase(root, q.id) : null;
  if (q.id && !selected) throw httpError(404, 'Benchmark case not found.');
  const rows = items.map(item => [link('/benchmarks/cases', {id:item.id}, item.title),
    `<code>${esc(item.projectRef || 'HEAD')}</code>`, esc(item.grader?.kind === 'node' ? 'Node script' : 'GDLI command'), evidence(item.evidence),
    link('/benchmarks/new', {case:item.id}, 'Configure run')]);
  return {title:'Cases',body:header('cases', selected ? link('/benchmarks/cases', {create:1}, 'New case', 'button primary') :
      items.length && q.create !== '1' ? link('/benchmarks/cases', {create:1}, 'New case', 'button primary') : '') +
    section('Saved cases', table(['Case', 'Starting ref', 'Grader', 'Evidence', ''], rows, 'No cases saved.')) +
    (selected || !items.length || q.create === '1' ? section(selected ? `Edit ${selected.title}` : 'New case', caseForm(selected || {}, Boolean(selected), q.saved === '1')) : '')};
}

function runForm(items, selected, q) {
  const initial = selected?.id || items[0]?.id;
  const byId = Object.fromEntries(items.map(item => [item.id, {fixedRef:item.fixedRef, grader:item.grader?.kind, prompts:Object.keys(item.prompts || {})}]));
  let mode = Object.hasOwn(modes, q.mode) ? q.mode : selected?.fixedRef ? 'verify' : 'compare';
  if (mode === 'verify' && !byId[initial]?.fixedRef) mode = 'compare';
  return `<form class="benchmark-form" data-benchmark-action="preview" data-benchmark-cases="${esc(format(byId))}">
    <div class="benchmark-fields">${select('caseId', 'Case', Object.fromEntries(items.map(item => [item.id, item.title])), initial)}
      ${select('mode', 'Run mode', modes, mode)}</div>
    <p class="meta" data-benchmark-mode-note></p>
    <div class="benchmark-fields benchmark-variants" data-benchmark-modes="compare agent"${mode === 'verify' ? ' hidden' : ''}>
    ${['baseline', 'candidate'].map((side, index) => `<fieldset><legend>${index ? 'Candidate' : 'Baseline'}</legend>
      <div data-benchmark-modes="compare"${mode === 'compare' ? '' : ' hidden'}>${input(`${side}Project`, 'Project ref', q[side], 'placeholder="Case default"')}</div>
      <div data-benchmark-modes="agent"${mode === 'agent' ? '' : ' hidden'}>
        ${input(`${side}Tool`, 'GDLI ref', mode === 'agent' ? q[side] : '', 'placeholder="Installed GDLI"')}
        ${select(`${side}Prompt`, 'Prompt variant', {'':'Case prompt', ...Object.fromEntries((byId[initial]?.prompts || []).map(name => [name, name]))}, '')}
      </div>
    </fieldset>`).join('')}
    </div>
    <details><summary>Run settings</summary><div class="benchmark-fields">
      <div data-benchmark-modes="agent"${mode === 'agent' ? '' : ' hidden'}>${input('model', 'Model', '', 'placeholder="Benchmark default"')}</div>
      <div data-benchmark-modes="agent"${mode === 'agent' ? '' : ' hidden'}>${select('reasoning', 'Reasoning', {'':'Benchmark default', none:'None', minimal:'Minimal', low:'Low', medium:'Medium', high:'High', xhigh:'Extra high', max:'Maximum'}, '')}</div>
      <div data-benchmark-modes="compare agent"${mode === 'verify' ? ' hidden' : ''}>${input('attempts', 'Attempts per side', '1', 'type="number" min="1" max="20" step="1"')}</div>
      ${['baseline','candidate'].map((side, index) => `<div data-benchmark-tool-ref${mode === 'compare' && byId[initial]?.grader === 'gdli' ? '' : ' hidden'}>
        ${input(`${side}CompareTool`, `${index ? 'Candidate' : 'Baseline'} GDLI ref`, '', 'placeholder="Project build or installed GDLI"')}</div>`).join('')}
      ${input('timeout', 'Deadline per step in seconds', '', 'type="number" min="1" max="1800" step="1" placeholder="Benchmark default"')}
      ${input('godot', 'Godot executable', '', 'placeholder="Auto-discover"')}
    </div></details>
    <div class="benchmark-actions"><button type="submit" class="button primary">Review run</button><span role="status" data-benchmark-message></span></div>
    <section class="benchmark-preview" data-benchmark-preview hidden aria-labelledby="benchmark-preview-title">
      <h3 id="benchmark-preview-title">Review pinned inputs</h3><div data-benchmark-preview-body></div>
      <button type="submit" class="button primary" value="submit">Submit run</button>
    </section>
  </form>`;
}

function newRunPage(root, q) {
  const items = jobs.listCases(root);
  const selected = q.case ? items.find(item => item.id === q.case) : items[0];
  if (q.case && !selected) throw httpError(404, 'Benchmark case not found.');
  return {title:'New run',body:header('runs') + section('New run', items.length ? runForm(items, selected, q) :
    `<p>Create a case to set the starting revision and grader for your run.</p><p>${link('/benchmarks/cases', {create:1}, 'New case', 'button primary')}</p>`)};
}

function formatDuration(seconds) {
  return Number.isFinite(seconds) && seconds >= 0 ? `${seconds.toFixed(2)} s` : '—';
}

function medianDuration(attempts, read) {
  const values = attempts.map(read).filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function summarizeSide(run, side) {
  const attempts = (run.attempts || []).filter(row => row.side === side);
  const scored = attempts.filter(row => row.outcome === 'pass' || row.outcome === 'fail');
  const excluded = [
    ['timeout', 'timeout', 'timeouts'],
    ['invalid-repair', 'invalid repair', 'invalid repairs'],
    ['cancelled', 'cancelled', 'cancelled'],
  ].map(([outcome, singular, plural]) => {
    const count = attempts.filter(row => row.outcome === outcome).length;
    return {count, singular, plural};
  });
  const errors = attempts.length - scored.length - excluded.reduce((sum, group) => sum + group.count, 0);
  excluded.push({count:errors, singular:'error', plural:'errors'});
  const cleanupIssues = attempts.filter(row => row.cleanupError).length;
  return {
    passed:scored.filter(row => row.outcome === 'pass').length, scored:scored.length, total:attempts.length,
    agent:medianDuration(scored, row => row.agentSeconds ?? row.seconds),
    grading:medianDuration(scored, row => row.gradingSeconds),
    excluded:excluded.filter(group => group.count).map(({count, singular, plural}) => `${count} ${count === 1 ? singular : plural}`).join(' · '),
    cleanupIssues,
  };
}

function formatPasses(side) {
  return side.scored ? `${side.passed} / ${side.scored}` : '—';
}

function comparison(run) {
  const summary = Object.keys(sides).map(side => summarizeSide(run, side));
  const row = (name, render) => `<tr><th scope="row">${name}</th>${summary.map(side => `<td>${render(side)}</td>`).join('')}</tr>`;
  return `<section class="panel benchmark-panel" data-benchmark-comparison aria-labelledby="benchmark-comparison">
    <div class="section-head"><h2 id="benchmark-comparison">Comparison</h2><a href="#benchmark-attempts">View attempts</a></div>
    <div class="table-scroll"><table class="data-table benchmark-comparison"><thead><tr>
      <th scope="col">Measure</th>${Object.values(sides).map(name => `<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>
      ${row('Passes / scored', side => `<strong>${formatPasses(side)}</strong>${side.scored ? ` <span class="meta">(${Math.round(100 * side.passed / side.scored)}%)</span>` : ''}`)}
      ${run.plan?.mode === 'agent' ? row('Median agent time', side => formatDuration(side.agent)) : ''}
      ${row('Median grading time', side => formatDuration(side.grading))}
      ${row('Unscored attempts', side => esc(side.excluded || (side.total ? 'None' : '—')))}
      ${summary.some(side => side.cleanupIssues) ? row('Cleanup issues', side => String(side.cleanupIssues)) : ''}
    </tbody></table></div>
    <p class="meta benchmark-comparison-note">${run.plan?.mode === 'verify' ? 'Verification expects the baseline to fail and the candidate to pass. ' : ''}Medians use scored attempts.</p>
  </section>`;
}

function attemptArtifacts(run, row, index) {
  return Object.entries(row.artifacts || {}).filter(([, name]) => typeof name === 'string').map(([key, name], i) =>
    `<details class="benchmark-artifact" data-benchmark-artifact="${esc(url('/benchmarks/artifact', {id:run.id, name}))}">
      <summary>${esc(Object.hasOwn(artifactLabels,key) ? artifactLabels[key] : key)}</summary>
      <pre data-benchmark-artifact-body aria-label="Attempt ${index + 1}, artifact ${i + 1}"></pre>
    </details>`).join('');
}

function attemptRows(run) {
  return (run.attempts || []).map((row, index) => [esc(Object.hasOwn(sides, row.side) ? sides[row.side] : row.side || '—'),
    esc(row.attempt ?? index + 1), esc(row.outcome || '—'),
    formatDuration(row.setupSeconds), formatDuration(row.agentSeconds ?? row.seconds),
    formatDuration(row.gradingSeconds), formatDuration(row.cleanupSeconds),
    attemptEvidence(run, row, index) || '—']);
}

function attemptEvidence(run, row, index) {
  const messages = [row.error, ...(row.technicalErrors || []), row.cleanupError].filter(Boolean);
  const calls = row.toolCalls?.gdliCommands;
  const commands = calls?.length ? `<details class="benchmark-artifact"><summary>GDLI commands (${calls.length})</summary><ul>${calls.map(call =>
    `<li><code>${esc(call.verb)}</code> · ${esc(call.outcome)} · ${formatDuration(call.durationMs / 1000)}${call.connectRetries ? ` · ${esc(call.connectRetries)} connection retries` : ''}</li>`).join('')}</ul></details>` : '';
  return messages.map(message => `<p class="error">${esc(message)}</p>`).join('') + commands + attemptArtifacts(run, row, index);
}

function liveRun(run) {
  return `<div class="benchmark-live" data-benchmark-live="${esc(run.id)}"${activeStatuses.has(run.status) ? ' data-benchmark-running' : ''}>
    <div class="benchmark-run-status" data-benchmark-run-status><p aria-live="polite"><strong>${esc(statusLabel(run))}</strong>${run.plan?.mode ? ` · ${esc(modes[run.plan.mode] || run.plan.mode)}` : ''} · ${timeLabel(run.createdAt)}${run.finishedAt ? ` · Finished ${timeLabel(run.finishedAt)}` : ''}</p>
      ${run.error ? `<p class="error">${esc(run.error)}</p>` : ''}
      ${run.cleanupError ? `<p class="error">Some temporary files could not be removed. ${esc(run.cleanupError)}</p>` : ''}
      ${activeStatuses.has(run.status) && !run.cancellationRequested ? `<form data-benchmark-action="cancel" data-id="${esc(run.id)}"><button class="button" type="submit">Cancel run</button> <span role="status" data-benchmark-message></span></form>` : ''}</div>
    ${comparison(run)}
    ${section('Attempts', table(['Side', 'Attempt', 'Outcome', 'Setup', 'Agent', 'Grading', 'Cleanup', 'Evidence'], attemptRows(run),
      activeStatuses.has(run.status) ? 'Waiting for the first attempt.' : 'No attempts were recorded.', 'data-benchmark-attempts'), 'benchmark-attempts')}</div>`;
}

function runPage(root, q) {
  const run = q.id && jobs.getRun(root, q.id);
  if (!run) throw httpError(404, 'Benchmark run not found.');
  const name = run.plan?.case?.title || run.id;
  const usesGdli = run.plan?.mode === 'agent' || run.plan?.grader?.kind === 'gdli';
  const sideInputs = Object.entries(sides).map(([side, label]) => {
    const configured = run.plan?.[side];
    return `<div><dt>${label}</dt><dd><code>${esc(configured?.projectRevision || configured?.projectRef || '—')}</code>
      ${usesGdli && configured?.toolRef ? `<br>GDLI <code>${esc(configured.toolRef)}</code>` : ''}</dd></div>`;
  }).join('');
  return {title:name,body:header('runs', link('/benchmarks/new', {case:run.plan?.case?.id, mode:run.plan?.mode}, 'New run', 'button')) +
    section(name, `<details><summary>Pinned run inputs</summary>
    <dl class="benchmark-run-facts"><div><dt>Run</dt><dd><code>${esc(run.id)}</code></dd></div>${sideInputs}
    ${run.plan?.case?.evidence ? `<div><dt>Evidence</dt><dd>${evidence(run.plan.case.evidence)}</dd></div>` : ''}</dl>
    <pre>${esc(format(run.plan, {}))}</pre></details>`) + liveRun(run)};
}

function httpError(statusCode, message) { return Object.assign(new Error(message), {statusCode}); }

async function action(root, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Send a benchmark action.');
  if (body.action === 'save-case') return {status:200,data:await jobs.saveCase(root, body.case)};
  if (body.action === 'preview') return {status:200,data:await jobs.preview(root, body.request)};
  if (body.action === 'submit') return {status:202,data:await jobs.submit(root, body.request)};
  if (body.action === 'cancel') return {status:200,data:await jobs.cancel(root, body.id)};
  throw httpError(400, 'Choose a benchmark action.');
}

module.exports = {runsPage, casesPage, newRunPage, runPage, action, artifact:jobs.readArtifact};
