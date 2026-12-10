import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tokenFields, tokenUsage } from './metrics.mjs';

export const scoredOutcomes = new Set(['pass', 'fail', 'invalid-repair', 'tool-policy-error', 'evidence-fail']);

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

function sum(rows, field) {
  const values = rows.map(row => row[field]).filter(Number.isFinite);
  return values.length ? values.reduce((total, count) => total + count, 0) : null;
}

function tokensFor(row) {
  return row.tokens ?? (row.usage ? tokenUsage([{ type: 'turn.completed', usage: row.usage }]) : null);
}

function summarizeTokens(rows, source) {
  const tokens = rows.map(tokensFor).filter(usage => usage?.source === source);
  return {
    attempts: tokens.length,
    ...Object.fromEntries(tokenFields.flatMap(field => {
      const total = sum(tokens, field);
      return total === null ? [] : [[field, total]];
    })),
  };
}

function summarize(rows) {
  const measured = rows.filter(row => !row.discarded && scoredOutcomes.has(row.outcome));
  const passes = measured.filter(row => row.outcome === 'pass');
  const tools = measured.map(row => row.toolCalls ?? {});
  function totalsByName(key) {
    const totals = Object.create(null);
    for (const calls of tools) {
      for (const [name, count] of Object.entries(calls[key] ?? {})) totals[name] = (totals[name] ?? 0) + count;
    }
    return totals;
  }
  return {
    attempts: rows.filter(row => !row.discarded).length,
    discardedRuns: rows.filter(row => row.discarded).length,
    setupErrors: rows.filter(row => row.outcome === 'setup-error' && !row.discarded).length,
    scored: measured.length,
    passes: passes.length,
    passRate: measured.length ? passes.length / measured.length : null,
    medianScoredSeconds: median(measured.map(row => row.seconds)),
    medianPassSeconds: median(passes.map(row => row.seconds)),
    shellCalls: sum(tools, 'shellCalls') ?? 0,
    shellCommands: sum(tools, 'shellCommands') ?? 0,
    gdliCalls: sum(tools, 'gdli') ?? 0,
    mcpCalls: tools.reduce((total, calls) => total + (calls.mcp?.length ?? 0), 0),
    shellByCommand: totalsByName('shellByCommand'),
    gdliByVerb: totalsByName('gdliByVerb'),
    mcpByTool: totalsByName('mcpByTool'),
    tokens: { provider: summarizeTokens(measured, 'provider'), estimate: summarizeTokens(measured, 'estimate'),
      unavailable: measured.filter(row => !tokensFor(row)).length },
  };
}

function group(rows, fields) {
  const groups = new Map();
  for (const row of rows) {
    const dimensions = Object.fromEntries(fields.map(field => [field, row[field]]));
    const key = JSON.stringify(dimensions);
    if (!groups.has(key)) groups.set(key, { dimensions, rows: [] });
    groups.get(key).rows.push(row);
  }
  return Array.from(groups.values(), ({ dimensions, rows }) => ({ ...dimensions, ...summarize(rows) }));
}

function reportData(data) {
  const results = data.results.map(row => ({ ...row, suite: row.suite ?? data.suite,
    reasoning: row.reasoning ?? (typeof data.reasoning === 'string' ? data.reasoning : 'unknown') }));
  const totals = summarize(results);
  const spent = {
    fixtureSeconds: data.fixtureSeconds ?? null,
    setupSeconds: sum(results, 'setupSeconds'),
    scoredAgentSeconds: sum(results.filter(row => !row.discarded && scoredOutcomes.has(row.outcome)), 'seconds'),
    technicalAgentSeconds: sum(results.filter(row => row.discarded || !scoredOutcomes.has(row.outcome)), 'seconds'),
    supersededAgentSeconds: data.supersededAgentSeconds ?? null,
    gradingSeconds: sum(results, 'gradingSeconds'),
    cleanupSeconds: sum(results, 'cleanupSeconds'),
    tokens: { provider: summarizeTokens(results, 'provider'), estimate: summarizeTokens(results, 'estimate') },
  };
  return { ...data, results, totals, spent, bySuiteCategory: group(results, ['suite', 'category']),
    summary: group(results, ['suite', 'mode', 'reasoning']),
    byCategory: group(results, ['suite', 'category', 'mode', 'reasoning']) };
}

export function writeReport(output, data) {
  const report = reportData(data);
  const summaryPath = path.join(output, 'summary.json');
  writeFileSync(summaryPath, JSON.stringify(report, null, 2) + '\n');
  renderDashboard(summaryPath, report);
  return report.summary;
}

export function writeDashboard(summaryPath, data) {
  return renderDashboard(summaryPath, reportData(data));
}

const escape = value => String(value ?? '').replace(/[&<>"']/g,
  char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const count = value => Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
const seconds = value => Number.isFinite(value) ? value.toFixed(1) + ' s' : '—';
function duration(value) {
  if (!Number.isFinite(value) || value < 60) return seconds(value);
  const total = Math.round(value);
  const hours = Math.floor(total / 3600);
  return (hours ? hours + ' h ' : '') + Math.floor(total % 3600 / 60) + ' min ' + total % 60 + ' s';
}
const modes = { shell: 'Shell', gdli: 'GDLI', elemental: 'GDLI + Elemental', 'computer-use': 'Desktop', orebron: 'OREBRON' };
const suites = { arena: 'Arena', elemental: 'Elemental Delivery' };
const categories = { visual: 'Visual', 'one-line': 'One-line' };

function link(href, label) {
  return '<a href="' + href.split('/').map(encodeURIComponent).join('/') + '">' + escape(label) + '</a>';
}

function tokenDetails(usage) {
  if (!usage?.attempts) return '—';
  return count(usage.inputTokens) + ' in / ' + count(usage.outputTokens) + ' out' +
    (usage.cachedInputTokens !== undefined ? '<small>' + count(usage.cachedInputTokens) + ' cached</small>' : '') +
    (usage.reasoningOutputTokens !== undefined ? '<small>' + count(usage.reasoningOutputTokens) + ' reasoning</small>' : '');
}

function summaryRow(row, comparison) {
  const label = escape(suites[row.suite] ?? row.suite) + ' · ' + escape(categories[row.category] ?? row.category);
  const rate = row.passRate === null ? '' : '<meter min="0" max="1" value="' + row.passRate + '" aria-label="Pass rate"></meter>';
  return '<tr><th scope="row">' + label + '</th>' +
    (comparison ? '<td>' + escape(modes[row.mode] ?? row.mode) + ' · ' + escape(row.reasoning) + '</td>' : '') +
    '<td>' + row.passes + '/' + row.scored + rate + '</td><td>' + seconds(row.medianScoredSeconds) + '</td><td>' +
    seconds(row.medianPassSeconds) + '</td>' +
    (comparison ? '<td>' + count(row.shellCalls) + ' / ' + count(row.shellCommands) + '</td><td>' +
      count(row.gdliCalls) + ' / ' + count(row.mcpCalls) + '</td>' : '') +
    '<td>' + tokenDetails(row.tokens.provider) + '</td>' +
    (comparison ?
      '<td>' + tokenDetails(row.tokens.estimate) + '</td><td>' + count(row.tokens.unavailable) +
      '</td><td>' + count(row.discardedRuns) + ' / ' + count(row.setupErrors) + '</td>' : '') + '</tr>';
}

function attemptRow(root, row) {
  const files = String(row.directory ?? '').split(/[\\/]/);
  const safe = files.every(part => part && part !== '.' && part !== '..' && !part.includes(':'));
  const links = safe ? [
    ['repair.diff', 'Patch'], ['agent.jsonl', 'Trace'], ['grader.log', 'Grader'], ['evidence-grader.log', 'Evidence check'],
    ['before.png', 'Before'], ['after.png', 'After'], ['tool-host-probe.log', 'Host probe'], ['cleanup.log', 'Cleanup'],
  ].flatMap(([file, label]) => existsSync(path.join(root, ...files, file)) ? [link([...files, file].join('/'), label)] : []) : [];
  const notes = [row.error, row.cleanupError].filter(Boolean).join('\n');
  const usage = tokensFor(row);
  const run = [row.attempt, row.run].filter(Boolean).join('.');
  return '<tr><th scope="row">' + escape(row.case) + '<small>' + escape(suites[row.suite] ?? row.suite) + '</small></th><td>' +
    escape(modes[row.mode] ?? row.mode) + ' · ' + escape(row.reasoning) + '</td><td>' + escape(run) + '</td>' +
    '<td><span class="' + (row.outcome === 'pass' && !row.discarded ? 'positive' : 'issue') + '">' +
    escape(row.discarded ? 'Discarded · ' + row.outcome : row.outcome) + '</span></td><td>' +
    seconds(row.seconds) + '</td><td>' + seconds(row.totalSeconds) + '</td><td>' +
    (usage ? escape(usage.source) + ' · ' + count(usage.inputTokens) + ' in / ' + count(usage.outputTokens) + ' out' : '—') +
    '</td><td class="artifacts">' + links.join(' ') + (notes ? '<details><summary>Diagnostics</summary><pre>' +
      escape(notes) + '</pre></details>' : '') + '</td></tr>';
}

function renderDashboard(summaryPath, report) {
  const root = path.dirname(summaryPath);
  const output = path.join(root, 'index.html');
  const status = { running: 'In progress', verified: 'Fixtures verified', complete: 'Complete',
    'setup-error': 'Setup error', 'cleanup-error': 'Fixture cleanup incomplete' };
  const projectRevision = report.sourceRevision ? ' · Elemental revision ' + escape(report.sourceRevision.slice(0, 12)) : '';
  const attempts = report.planned == null ? count(report.totals.attempts) :
    count(report.totals.attempts) + ' / ' + count(report.planned);
  const cost = [
    ['Wall time', report.elapsedSeconds], ['Fixture preflight', report.spent.fixtureSeconds],
    ['Attempt setup', report.spent.setupSeconds], ['Scored agent runs', report.spent.scoredAgentSeconds],
    ['Discarded or unscored agent runs', report.spent.technicalAgentSeconds], ['Grading and artifact collection', report.spent.gradingSeconds],
    ['Attempt cleanup', report.spent.cleanupSeconds],
  ];
  if (report.spent.supersededAgentSeconds !== null) cost.push(['Superseded agent runs', report.spent.supersededAgentSeconds]);
  const html = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>GDLI benchmark</title><style>' + css + '</style></head><body><main>' +
    '<header><div><h1>GDLI benchmark</h1><p>' + escape(report.model) + projectRevision + '</p></div>' +
    link(path.basename(summaryPath), 'Raw JSON') + '</header>' +
    '<dl class="stats"><div><dt>Status</dt><dd>' + (status[report.status] ?? 'Recorded run') +
    '</dd></div><div><dt>Finished cells</dt><dd>' + attempts + '</dd></div><div><dt>Scored passes</dt><dd>' +
    report.totals.passes + ' / ' + report.totals.scored + '</dd></div><div><dt>Discarded attempts</dt><dd>' +
    report.totals.discardedRuns + '</dd></div><div><dt>Setup errors</dt><dd>' +
    report.totals.setupErrors + '</dd></div></dl>' +
    (report.error ? '<pre class="issue">' + escape(report.error) + '</pre>' : '') +
    (report.cleanupWarnings ?? []).map(warning => '<p class="issue">Retained fixture ' + escape(warning.directory) +
      '</p><pre>' + escape(warning.error) + '</pre>').join('') +
    '<section><h2>Run time</h2><dl class="stats compact">' + cost.map(([label, value]) =>
      '<div><dt>' + label + '</dt><dd title="' + seconds(value) + '">' + duration(value) + '</dd></div>').join('') +
    '</dl><p>Run-time totals include retries. Agent time excludes fixture preparation and grading.</p>' +
    '<dl class="stats compact"><div><dt>Provider tokens across attempts</dt><dd>' + tokenDetails(report.spent.tokens.provider) +
    '</dd></div><div><dt>Estimated tokens across attempts</dt><dd>' + tokenDetails(report.spent.tokens.estimate) +
    '</dd></div></dl></section>' +
    '<section><h2>Case categories</h2>' + table(['Suite · category', 'Passes', 'Median scored', 'Median passing', 'Provider tokens'],
      report.bySuiteCategory.map(row => summaryRow(row, false))) + '</section>' +
    '<section><h2>Mode and reasoning comparison</h2>' + table(['Suite · category', 'Mode · effort', 'Passes', 'Median scored',
      'Median passing', 'Shell batches / commands', 'GDLI / MCP calls', 'Provider tokens', 'Estimated tokens', 'Unreported tokens (runs)', 'Retries / setup errors'],
      report.byCategory.map(row => summaryRow(row, true))) +
    '<p>Comparison totals use scored runs. Estimated tokens cover visible text only.</p></section>' +
    '<section><h2>Attempts</h2>' + table(['Case', 'Mode · effort', 'Attempt.run', 'Outcome', 'Agent time', 'Total time', 'Tokens', 'Artifacts'],
      report.results.map(row => attemptRow(root, row))) + '</section></main></body></html>\n';
  writeFileSync(output, html);
  return output;
}

function table(headers, rows) {
  return '<div class="table" tabindex="0" role="region" aria-label="' + escape(headers[0]) + ' results"><table><thead><tr>' +
    headers.map(label => '<th scope="col">' + label + '</th>').join('') +
    '</tr></thead><tbody>' + (rows.join('') || '<tr><td colspan="' + headers.length + '">No attempts recorded yet.</td></tr>') +
    '</tbody></table></div>';
}

const css = `
  :root{color-scheme:light dark;font:15px/1.5 system-ui,sans-serif;--surface:#fff;--background:#f4f6f8;--text:#1c2835;--muted:#4b5d6f;--border:#d6dfe8;--accent:#185aa0;--pass:#18734f;--issue:#9c481d}
  @media(prefers-color-scheme:dark){:root{--surface:#16202c;--background:#101720;--text:#eaf0f6;--muted:#adc0d2;--border:#384958;--accent:#91c7ff;--pass:#76d6ac;--issue:#ffb68d}}
  *{box-sizing:border-box}body{margin:0;background:var(--background);color:var(--text)}main{max-width:1560px;margin:auto;padding:clamp(16px,4vw,48px)}
  header{display:flex;justify-content:space-between;align-items:center;gap:20px;border-bottom:1px solid var(--border);padding-bottom:14px}
  h1,h2,p,dl{margin:0}h1{font-size:clamp(25px,4vw,40px);letter-spacing:-.04em}h2{font-size:19px;margin-bottom:12px}
  p,dt,small{color:var(--muted)}section{margin-top:28px}section p{margin-top:8px}a{color:var(--accent)}a,summary{cursor:pointer}
  :focus-visible{outline:2px solid var(--accent);outline-offset:2px}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:8px;margin-top:14px}
  .stats div{padding:10px 12px;border:1px solid var(--border);background:var(--surface);border-radius:8px}.stats dt{font-size:13px}.stats dd{margin:0;font-size:22px;font-weight:650}.compact dd{font-size:17px}
  .table{overflow:auto;border:1px solid var(--border);border-radius:8px;background:var(--surface)}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
  th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--border);vertical-align:top}thead th{font-size:13px;color:var(--muted);background:var(--background);min-width:90px}
  tbody tr:last-child>*{border-bottom:0}small{display:block}meter{display:block;width:62px;height:8px;margin-top:3px}::-webkit-meter-optimum-value{background:var(--pass)}
  .artifacts{min-width:170px}.artifacts a{display:inline-block;margin-right:8px}.positive{color:var(--pass)}.issue{color:var(--issue)}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-width:55ch}
`;
