const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { printLine } = require('./format');
const { readReportEvents, status, setEnabled } = require('./trace-store');
const { buildReport, renderText, renderHtml } = require('./trace-report');
const { aliasFor, resolveAlias } = require('./trace-alias');
const { harnessIdentity, captureIdentity, runnerStatus, labelFor } = require('./trace-harness');
const review = require('./trace-review');
const { checkHealth, renderHealth } = require('./trace-health');
const diagnostics = require('./trace-diagnostics');
const privacy = require('./trace-privacy');

const HELP = `gdli traces · project-local observability
  enable | disable | status       Configure capture. GDLI_TRACE=1 or 0 overrides locally.
  parameters on | off             Opt in to saving argument values and intent labels.
  status [--clear-errors]         Test recording and acknowledge saved recording errors.
  report                          Read a compact summary. --json uses the same view.
  show B-id[,B-id] [--packet E-id]    Recall only these bursts, expanded.
  dashboard [--port N]            Browse bursts, packets and findings on a local web server.
  view [--out FILE.html]          Write an expandable, standalone human report.
    --only B-id                   Export one burst, including its selected page of calls.
    --expand B-id,B-id            Include individual calls for selected bursts.
    --outcome error|unknown|ok --rows N --offset N   Page through matching calls in a burst.
    --collapse B-id | --exclude B-id   Collapse details or remove a burst from the view.
    --focus P-id | --thread ID|current | --source development|test|experiment|review|all
    --limit N | --packet E-id     Change the view size or inspect frozen evidence.
    --trends                      Compare weekly activity, failures and script usage.
    --include-review              Include marked review calls in the live development sample.
    --context                     Show linked public harness messages between commands.
    --full-commands               Print unabridged command arguments in expanded text rows.
    --profile                     Include elapsed time and trace read counts.
    --reindex                     Refresh live report indexes after editing event files by hand.
  due [--min-bursts N] [--min-threads N] [--feature LABEL] [--source SOURCE]
  next                            Get one agent job for the evidence or unfinished findings.
  prepare [--feature LABEL] [--source SOURCE]   Freeze new evidence or resume its review.
    --source experiment --from WORKTREE         Preserve experiment evidence in this project.
  packets [--limit N] [--offset N] | finish E-id   List recent evidence or mark a packet reviewed.
  record --file finding.json [--context]   Save a claim with optional transcript excerpts.
  findings [F-id] [--limit N] [--offset N]   List recent claims or inspect one finding's full history.
  correct F-id --note TEXT        Append a human correction to a finding.
  health [--base REF]             Measure the candidate change against a Git baseline.

Use three-word names or the original IDs for bursts, packets, patterns and findings.
Project metadata capture defaults to on. Parameter capture defaults to off.
Use GDLI_TRACE_SOURCE=test, review or experiment on child processes.
Every command accepts --json. Plain reports are regenerated for each selection.`;

const detail = ['outcome', 'rows', 'offset', 'context', 'full-commands', 'profile', 'reindex', 'include-review'];
const projections = ['expand', 'collapse', 'exclude', 'focus', 'thread', 'source', 'limit', 'packet', 'trends', ...detail];
const flags = {
  help: [], enable: [], disable: [], parameters: [], status: ['clear-errors'], dashboard: ['port'],
  report: projections, show: ['packet', 'source', ...detail], view: [...projections, 'out', 'only'],
  due: ['min-bursts', 'min-threads', 'feature', 'source'], next: ['min-bursts', 'min-threads', 'feature', 'source'],
  prepare: ['feature', 'source', 'from'],
  packets: ['limit', 'offset'], finish: [], record: ['file', 'context'], findings: ['limit', 'offset'], correct: ['note'], health: ['base']
};
const booleanFlags = new Set(['trends', 'context', 'full-commands', 'clear-errors', 'profile', 'reindex', 'include-review']);
function optionsFor(command, args) {
  if (!Object.hasOwn(flags, command)) throw new Error('Unknown traces command: ' + command + '. Run gdli traces help.');
  const options = { json: { type: 'boolean' } };
  for (const name of flags[command]) options[name] = { type: booleanFlags.has(name) ? 'boolean' : 'string' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const positionalCount = ['finish', 'correct', 'show', 'parameters'].includes(command) ? 1 : 0;
  if (positionals.length !== positionalCount && !(command === 'findings' && positionals.length === 1)) {
    throw new Error('Unexpected number of arguments for traces ' + command);
  }
  return { values, id: positionals[0] };
}
function numberOption(value, name, minimum = 1) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
    throw new Error('--' + name + ' expects an integer of at least ' + minimum);
  }
  return Number(value);
}
function list(value) { return value ? value.split(',').map(id => id.trim()).filter(Boolean) : []; }
function preview(s, max = 150) {
  const line = s.replace(/\s+/g, ' ');
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}
function findingSummary(f) {
  const last = f.revisions.at(-1);
  return { id: f.id, alias: aliasFor(f.id), source: f.source, claim: preview(f.claim), latest: last?.kind || 'finding',
    update: last ? preview(last.note) : undefined, verdict: last?.verdict, disposition: last?.disposition, revisions: f.revisions.length };
}
function findingLine(f) {
  return f.alias + (f.source ? ' · ' + f.source : '') + ' · ' + f.claim +
    (f.update ? '\n  ' + [f.latest, f.verdict || f.disposition, f.update].filter(Boolean).join(' · ') : '');
}
async function citedContext(root, input) {
  if (!input?.packetId || !Array.isArray(input.burstIds) || !input.burstIds.length) {
    throw new Error('--context requires packetId and burstIds on this finding or revision');
  }
  const packet = review.packetById(root, input.packetId);
  const { bursts } = buildReport(packet.events, {source: packet.source, groups: packet.bursts, only: input.burstIds});
  await require('./trace-context').attachContext(bursts, packet.events);
  return bursts.filter(b => b.context?.matched).map(b => {
    const context = b.context;
    // The timeline and the sampled requests/results may cite the same line.
    const samples = context.evidence.filter(item => ['request', 'tool'].includes(item.kind));
    const evidence = [...new Map(samples.concat(context.timeline).map(item =>
      [[item.toolCallId, item.line, item.kind].join('/'), item])).values()].sort((a, b) => a.line - b.line);
    return {burstId: b.id, context: {...context, evidence}};
  });
}

function contextLines(entry) {
  return (entry.transcriptContext || entry.codexContext || []).flatMap(({burstId, context}) => [
    '  ' + labelFor(context.harness || 'codex') + ' · ' + aliasFor(burstId) + ' · ' + context.summary,
    ...(context.evidence || []).map(e => '    ' + e.kind + ' · ' + e.text)
  ]);
}
async function run(root, args) {
  let command = 'report';
  const index = args.findIndex(a => a !== '--json');
  if (index >= 0 && !args[index].startsWith('--')) {
    command = args[index];
    args = args.filter((_, i) => i !== index);
  } else if (args.includes('--help')) { command = 'help'; args = args.filter(a => a !== '--help'); }
  const { values: v, id } = optionsFor(command, args);
  const print = (line, data) => printLine(line, v.json, data);
  if (command === 'help') print(HELP, { usage: HELP });
  else if (command === 'dashboard') {
    const {url, server, close} = await require('./trace-dashboard').startDashboard(root, {port:numberOption(v.port, 'port', 0)});
    const stop = () => void close().catch(error => { console.error(error.message); process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
    server.once('close', () => {
      for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop);
    });
    print('GDLI trace dashboard · ' + url + '\nPress Ctrl+C to stop.', {url});
  }
  else if (['enable', 'disable', 'status', 'parameters'].includes(command)) {
    if (command === 'parameters') {
      if (!['on', 'off'].includes(id)) throw new Error('Use gdli traces parameters on or off');
      privacy.setCaptureParameters(root, id === 'on');
    }
    if (command === 'enable' || command === 'disable') setEnabled(root, command === 'enable');
    if (v['clear-errors']) diagnostics.issues(root, true);
    const state = status(root);
    const source = review.SOURCES.includes(process.env.GDLI_TRACE_SOURCE) ? process.env.GDLI_TRACE_SOURCE : 'development';
    state.writable = state.enabled ? diagnostics.probe(root, source) : null;
    state.errors = diagnostics.issues(root);
    state.warnings = privacy.privacyWarnings(root);
    try { state.harness = captureIdentity(); } catch { state.harness = harnessIdentity(); }
    state.reviewRunner = runnerStatus(state.harness);
    const lines = ['Recording ' + (state.enabled ? 'enabled' : 'disabled') + ' for ' + root,
      'Parameter capture ' + (state.captureParameters ? 'on' : 'off'), 'Harness · ' + state.harness.harness];
    if (state.harness.diagnostic) lines.push(state.harness.diagnostic);
    if (state.harness.threadId) {
      const meta = state.harness.agentMetadata || {};
      lines.push('Shell call · ' + (state.harness.toolCallId || 'unknown'), 'Model · ' + (meta.model || 'unknown'),
        'Reasoning · ' + (meta.reasoning || 'unknown') + (meta.variant ? ' · Variant ' + meta.variant : ''));
    }
    if (state.reviewRunner) lines.push(state.reviewRunner.available
      ? 'Review runner on PATH · ' + state.reviewRunner.command : state.reviewRunner.diagnostic);
    if (state.writable !== null) lines.push('Capture directory · ' + (state.writable ? 'writable' : 'unwritable'));
    if (state.errors.length) {
      state.clearCommand = diagnostics.clearCommand;
      for (const issue of state.errors) lines.push([issue.operation, issue.code, issue.file, issue.at].filter(Boolean).join(' · '));
      lines.push('Check the indicated file or directory and its permissions. After resolving the issue, run ' + state.clearCommand);
    }
    print([...lines, ...state.warnings].join('\n'), state);
  } else if (command === 'report' || command === 'view' || command === 'show') {
    const packet = v.packet ? review.packetById(root, v.packet) : null;
    if (packet && v.reindex) throw new Error('--reindex applies to live events only');
    const source = v.source || packet?.source || 'development';
    if (source !== 'all' && !review.SOURCES.includes(source)) throw new Error('Unknown source: ' + source);
    if (packet && source !== 'all' && source !== packet.source) throw new Error('Packet source is ' + packet.source);
    const started = performance.now();
    const metrics = v.profile ? {bucketsRead: 0, indexHits: 0, eventFilesRead: 0, eventsSkipped: 0, metadataRows: 0} : undefined;
    const current = v.thread === 'current' ? harnessIdentity() : undefined;
    let thread = current ? current.threadId : v.thread;
    const gdliSession = current && !thread ? current.gdliSession : undefined;
    if (current && !thread && !gdliSession) throw new Error('No usable chat or GDLI session is available in this shell');
    const alias = v.thread !== 'current' && /^[a-z]+-[a-z]+-[a-z]+$/.test(thread || '');
    const limit = numberOption(v.limit, 'limit'), rows = numberOption(v.rows, 'rows'), offset = numberOption(v.offset, 'offset', 0);
    let events = packet ? packet.events : readReportEvents(root, {source, thread: alias ? undefined : thread, metrics, reindex: v.reindex});
    if (!packet && source === 'development' && !v['include-review']) events = events.filter(e => !e.reviewActivity);
    if (packet && metrics) metrics.metadataRows = events.length;
    if (alias) {
      thread = resolveAlias(thread, events.map(e => e.threadId).filter(Boolean), 'chat');
    }
    const only = command === 'show' ? list(id) : (v.only !== undefined ? [v.only.trim()].filter(Boolean) : undefined);
    if (only && !only.length) throw new Error('Supply at least one burst ID');
    const report = buildReport(events, {
      source, thread, gdliSession, harness: gdliSession ? current.harness : undefined,
      focus: v.focus, only, groups: packet?.bursts, trends: v.trends, limit,
      expand: only || list(v.expand), exclude: list(v.collapse), hide: list(v.exclude),
      fullCommands: v['full-commands'], outcome: v.outcome, rows, offset
    });
    if (v.context) await require('./trace-context').attachContext(report.bursts, events);
    const entries = command === 'show' ? [] : review.findings(root, {
      source: packet ? undefined : source, packetId: packet?.id, limit: command === 'view' ? 10 : 3
    });
    function profile() {
      if (!metrics) return '';
      metrics.elapsedMs = Math.round(performance.now() - started);
      return '\nQuery · ' + metrics.elapsedMs + ' ms · ' + metrics.metadataRows + ' metadata rows · ' +
        metrics.eventFilesRead + ' event files read · ' + metrics.indexHits + '/' + metrics.bucketsRead + ' cached buckets';
    }
    if (command === 'view') {
      const dest = v.out ? path.resolve(v.out) : path.join(root, '.gdli', 'traces', 'report.html');
      if (!/\.html?$/i.test(dest)) throw new Error('--out expects an HTML file');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, renderHtml(report, entries, { packetId: packet?.id }), 'utf8');
      print(dest + profile(), { path: dest, packetId: packet?.id, profile: metrics });
    } else {
      if (packet) { report.packetId = packet.id; report.packetAlias = aliasFor(packet.id); }
      report.findings = entries.slice(0, 3).map(findingSummary);
      const lines = [renderText(report)];
      if (entries.length) lines.push('Recent findings · gdli traces findings <name>', ...report.findings.map(findingLine));
      if (metrics) report.profile = metrics;
      print(lines.join('\n') + profile(), report);
    }
  } else if (['due', 'prepare', 'next'].includes(command)) {
    const opts = { source: v.source, feature: v.feature, importing: Boolean(v.from), minBursts: numberOption(v['min-bursts'], 'min-bursts'), minThreads: numberOption(v['min-threads'], 'min-threads') };
    if (v.from && v.source !== 'experiment') throw new Error('--from requires --source experiment');
    const inputRoot = v.from ? path.resolve(v.from) : root;
    if (v.from && !fs.existsSync(path.join(inputRoot, 'project.godot'))) throw new Error('--from expects a Godot project root');
    const query = { source: opts.source || 'development' };
    const events = readReportEvents(inputRoot, query);
    if (command === 'next') {
      const job = review.nextJob(root, events, opts);
      print(job.ready ? job.prompt : 'No review work due.', job);
    } else if (command === 'due') {
      const { due } = review.evidence(root, events, opts);
      print((due.ready ? 'Due' : 'Waiting') + ' · ' + due.newBursts + ' new bursts across ' + due.newThreads +
        ' identified chats' + (due.reasons.length ? ' · ' + due.reasons.join(', ') : '') + (due.pendingPacket ? ' · ' + aliasFor(due.pendingPacket) : ''), due);
    } else {
      const p = review.prepare(root, events, opts);
      if (p) {
        const report = buildReport(p.events, { source: p.source, groups: p.bursts });
        const name = aliasFor(p.id);
        print(name + ' · ' + (p.feature || p.source) + '\n' + renderText(report) + '\nReopen with gdli traces report --packet ' + name,
          { packetId: p.id, packetAlias: name, source: p.source, feature: p.feature, report });
      } else print('No new evidence.', { packetId: null });
    }
  } else if (command === 'packets') {
    const summaries = review.packetSummaries(root, { limit: numberOption(v.limit, 'limit') ?? 10, offset: numberOption(v.offset, 'offset', 0) ?? 0 });
    print(summaries.map(p => [p.alias, p.source, p.calls + ' calls', p.finished ? 'reviewed' : 'open'].join(' · ')).join('\n') || 'No packets.', summaries);
  } else if (command === 'finish') {
    const data = review.finish(root, id);
    print('Reviewed ' + aliasFor(data.packetId), data);
  } else if (command === 'record' || command === 'correct') {
    if (command === 'record' && !v.file) throw new Error('Supply --file with the path to a finding or revision JSON object');
    const input = command === 'record' ? JSON.parse(fs.readFileSync(v.file, 'utf8').replace(/^\uFEFF/, '')) :
      { findingId: id, kind: 'correction', note: v.note };
    const data = review.record(root, input, v.context ? await citedContext(root, input) : undefined);
    print(aliasFor(data.id) + ' · ' + data.kind + ' · revision ' + data.revision, { ...data, alias: aliasFor(data.id) });
  } else if (command === 'findings') {
    if (id) {
      const f = review.finding(root, id);
      const lines = [aliasFor(f.id) + ' · revision ' + f.revision + ' · ' + f.claim, aliasFor(f.packetId) + ' · ' + f.burstIds.map(aliasFor).join(', ')];
      if (f.note) lines.push(f.note);
      lines.push(...contextLines(f));
      for (const r of f.revisions) {
        lines.push([r.kind, r.verdict || r.disposition, r.by, r.note, r.packetId && aliasFor(r.packetId), r.burstIds?.map(aliasFor).join(', ')].filter(Boolean).join(' · '));
        lines.push(...contextLines(r));
      }
      print(lines.join('\n'), { ...f, alias: aliasFor(f.id) });
    } else {
      const summaries = review.findings(root, {
        limit: numberOption(v.limit, 'limit') ?? 10, offset: numberOption(v.offset, 'offset', 0) ?? 0
      }).map(findingSummary);
      print(summaries.map(findingLine).join('\n') || 'No findings.', summaries);
    }
  } else if (command === 'health') {
    const data = checkHealth(root, v.base || 'HEAD');
    print(renderHealth(data), data);
    return ['blocked', 'unavailable'].includes(data.status) ? 1 : 0;
  }
  return 0;
}
module.exports = { run, HELP, flags, booleanFlags };
