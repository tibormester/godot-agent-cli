// Static HTML: native disclosures and fragment links also work in an offline file.
const { aliasFor } = require('./trace-alias');
const { labelFor } = require('./trace-harness');
const { duration, rowCommand, rowOutcome, hasDuration, short, burstPurpose, contextStatus, citationLabel, excerptLabel,
  detailRows, headerLabel, settingsLabel, callCount, updateTime, updateLabel } = require('./trace-report');

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}

function counts(entries) {
  const pairs = Object.entries(entries);
  const labels = pairs.slice(0, 4).map(([key, n]) => esc(key) + (n > 1 ? ' ×' + n : ''));
  if (pairs.length > 4) labels.push('+' + (pairs.length - 4) + ' more');
  return labels.join(', ');
}

function aliasLabel(id) {
  return `<code title="${esc(id)}">${esc(aliasFor(id))}</code>`;
}

function commandCell(e, legacy) {
  const command = legacy ? e.verb : rowCommand(e);
  const preview = short(command, 100);
  if (preview === command) return '<code>' + esc(command) + '</code>';
  return `<details class="long-command"><summary title="Show complete command"><code>${esc(preview)}</code></summary><code class="complete">${esc(command)}</code></details>`;
}

function updateRow(note, base, harness) {
  const location = citationLabel(note);
  const label = `<strong title="${esc(labelFor(harness) + ' transcript' + (location ? ' · ' + location : ''))}">${esc(updateLabel(note, harness))}</strong>`;
  const preview = short(note.text, 160);
  const message = preview === note.text ? label + ' ' + esc(note.text) :
    `<details class="long-note"><summary>${label} <span class="preview">${esc(preview)}</span></summary><div>${esc(note.text)}</div></details>`;
  return `<tr class="context-row"><td class="elapsed">${esc(updateTime(note.at, base))}</td><td colspan="4">${message}</td></tr>`;
}

function eventTable(burst, events) {
  const base = Date.parse(burst.at);
  const legacy = events.length && events.every(e => !e.command);
  let lastIntent;
  const body = [...detailRows(burst, events)].map(e => {
    if (e.kind === 'metadata') return `<tr class="settings-row"><th colspan="5">${esc(settingsLabel(burst.header.harness, e))}${e.continued ? ' (continued)' : ''}</th></tr>`;
    if (e.anchorEventId) return updateRow(e, base, burst.header.harness);
    const target = ['game', 'editor', 'both'].includes(e.target) ? e.target : 'auto';
    const latency = e.durationMs < 10 ? 'under10' : e.durationMs < 100 ? 'under100' : e.durationMs < 1000 ? 'under1000' : 'over1000';
    const elapsed = hasDuration(e) ? `<span class="latency ${latency}" title="${e.durationMs} ms">${duration(e.durationMs)}</span>` : '<span title="Duration unknown">—</span>';
    const outcome = e.outcome === 'error' ? ' class="error"' : '';
    const mixed = burst.intents && (burst.intents.length > 1 || burst.labeledCalls < burst.count);
    const intent = mixed && e.intent !== lastIntent ? `<div class="intent">${esc(e.intent || 'Untagged')}</div>` : '';
    lastIntent = e.intent;
    return `<tr><td class="elapsed">+${duration(Date.parse(e.at) - base)}</td><td class="invocation">${intent}${commandCell(e, legacy)}</td>
      <td><span class="target ${target}">${esc(e.target)}</span></td><td>${elapsed}</td><td${outcome}>${esc(rowOutcome(e))}</td></tr>`;
  }).join('');
  return `${legacy ? '<p class="meta">This recording contains command names only. Arguments are unavailable.</p>' : ''}<div class="scroll"><table class="calls"><thead><tr><th>Elapsed</th><th>Command</th><th>Target</th><th>Duration</th><th>Result</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function transcript(context, burstId, harness = context?.harness || 'codex', events) {
  if (!context) return '';
  const label = esc(labelFor(harness)) + (harness === 'human' ? '' : ' transcript') + (burstId ? ' · ' + esc(aliasFor(burstId)) : '') + ' · ' + esc(contextStatus(context));
  if (!context.matched) return `<p class="meta">${label}</p>`;
  const calls = events && new Set(events.map(e => e.toolCallId).filter(Boolean));
  const excerpts = burstId ? context.evidence : context.evidence.filter(item => item.kind === 'request' && calls?.has(item.toolCallId));
  const evidence = excerpts.map(item => `<li><b>${esc(excerptLabel(item, harness))}</b> ${esc(item.text)}</li>`).join('');
  return `<details class="transcript"><summary>${label}</summary><p>${esc(context.summary)}</p>${evidence ? '<ul>' + evidence + '</ul>' : ''}</details>`;
}

function savedContext(entry) {
  return (entry.transcriptContext || entry.codexContext || []).map(saved => transcript(saved.context, saved.burstId)).join('');
}

function renderHtml(report, findings = [], options = {}, pageFor) {
  const matching = report.bursts;
  const availableIds = new Set(matching.map(b => b.id));
  function burstLink(id) {
    return availableIds.has(id) ? `<a href="#${esc(id)}">${aliasLabel(id)}</a>` : aliasLabel(id);
  }
  function references(packetId, ids = []) {
    if (!packetId && !ids.length) return '';
    const exactSnapshot = packetId === options.packetId;
    const links = ids.map(id => exactSnapshot ? burstLink(id) : aliasLabel(id)).join(' · ');
    const command = 'gdli traces report' + (packetId ? ' --packet ' + aliasFor(packetId) : '') + (ids.length ? ' --expand ' + ids.map(aliasFor).join(',') : '');
    return `<p class="refs">Evidence ${packetId ? aliasLabel(packetId) : ''} ${links}</p><code class="command">${esc(command)}</code>`;
  }
  function burstDetail(b) {
    const {events, offset, pageSize, matched} = pageFor(b);
    const evidenceScope = options.packetId ? ' --packet ' + aliasFor(options.packetId) : ' --source ' + report.source;
    const next = offset + events.length;
    const command = 'gdli traces view --only ' + b.alias + evidenceScope + (report.outcome ? ' --outcome ' + report.outcome : '') +
      (b.context ? ' --context' : '') + ' --rows ' + pageSize + ' --offset ' + next;
    const filter = `<p class="meta">${events.length} of ${matched} matching rows · offset ${offset}${report.outcome ? ' · ' + esc(report.outcome) : ''}</p>` +
      (next < matched ? `<p>Next page <code class="command">${esc(command)}</code></p>` : '');
    const purpose = burstPurpose(b);
    return `<details class="burst"${b.events ? ' open' : ''}><summary><b>${esc(headerLabel(b))}</b> ${aliasLabel(b.id)} <span>${callCount(b.count)} · ${counts(b.targets)}</span> <span>${counts(b.outcomes)}</span><span class="mix">${purpose ? esc(purpose) + ' · ' : ''}${counts(b.verbs)}</span></summary>
      <div id="${esc(b.id)}" class="body"><p><time datetime="${esc(b.at)}">${esc(b.at)}</time> · ${duration(b.durationMs)} · ${esc(b.source)} · chat ${b.threadId ? aliasLabel(b.threadId) : 'unattributed'}${b.gdliSession ? ' · GDLI session ' + esc(b.gdliSession) : ''}${b.shellCalls ? ' · ' + callCount(b.shellCalls, 'distinct tool call') : ''}</p>
      ${b.intents?.length === 1 && b.labeledCalls === b.count && purpose !== b.intents[0] ? '<p>Intent · ' + esc(b.intents[0]) + '</p>' : ''}
      ${transcript(b.context, undefined, b.header.harness, events)}${filter}${eventTable(b, events)}</div></details>`;
  }
  const patterns = report.patterns.map(p => `<article><b>${esc(p.label)}</b><span>${p.burstCount} bursts · ${p.threadCount} known chats</span><div>${p.examples.map(burstLink).join(' · ')}</div></article>`).join('');
  const findingRows = findings.map(f => {
    const revisions = f.revisions || [];
    const latest = revisions.at(-1);
    const correction = revisions.filter(r => r.kind === 'correction').at(-1);
    const lead = [correction, latest !== correction && latest].filter(Boolean).map(r =>
      `<span class="meta">${esc(r.kind)} · ${esc(r.note?.slice(0, 120))}</span>`).join(' ');
    const verdict = entry => entry.kind === 'guardrail' && entry.verdict ? '<p>Guardrail verdict · ' + esc(entry.verdict) + '</p>' : '';
    const history = revisions.map(r => `<article><b>${esc(r.kind)}</b><span>${esc(r.at)} ${esc(r.by)}</span><p>${esc(r.note)}</p>${verdict(r)}
      ${r.packetId || r.burstIds?.length ? references(r.packetId || f.packetId, r.burstIds) : ''}${savedContext(r)}</article>`).join('');
    return `<details><summary>${aliasLabel(f.id)} <b>${esc(f.claim)}</b> ${lead}</summary><div class="body"><p>${esc(f.at)} ${esc(f.by)}</p>
      ${f.note ? '<p>' + esc(f.note) + '</p>' : ''}${verdict(f)}${references(f.packetId, f.burstIds)}${savedContext(f)}${history}
      <p>Append a correction in the project and regenerate this report.</p><code class="command">gdli traces correct ${esc(aliasFor(f.id))} --note "Your correction"</code></div></details>`;
  }).join('');
  const weeks = (report.trends || []).map(w => `<tr><td>${w.week}</td><td>${w.calls}</td><td>${w.threads}</td><td>${w.unattributed}</td>
    <td>${w.errors} (${w.errorRate == null ? 'n/a' : (100 * w.errorRate).toFixed(1) + '%'})</td><td>${w.unknown}</td><td>${counts(w.evalModes) || '—'}</td><td>${counts(w.verbOrigins)}</td></tr>`).join('');
  const s = report.summary;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>GDLI trace report</title><style>
    * { box-sizing:border-box }
    html { color-scheme:light }
    body { margin:0; color:#202c28; background:#f5f6f2; font:16px/1.5 'Source Sans 3',system-ui,sans-serif }
    main { max-width:1150px; margin:auto; padding:3rem clamp(1rem,5vw,4rem) }
    header { padding:1rem 0 1.8rem; border-bottom:3px solid #305f4f }
    h1 { font:normal clamp(2.4rem,6vw,4rem)/1.05 Georgia,serif; margin:0 0 1rem }
    h2 { font-size:1.25rem; margin:2rem 0 .6rem }
    p { margin:.6rem 0 }
    .meta,article span,.burst summary span,.refs { color:#4c6258 }
    a { color:#126143; text-underline-offset:3px }
    code { font: .85em ui-monospace,monospace; overflow-wrap:anywhere }
    article,details { padding:.65rem 0; border-bottom:1px solid #c9d4cd }
    article span { display:inline-block; margin-left:1rem }
    summary { cursor:pointer; padding:.2rem; overflow-wrap:anywhere }
    summary:focus-visible,a:focus-visible { outline:2px solid #126143 }
    summary>* { margin-right:.9rem }
    .body { margin:.75rem 0 0; padding:.5rem 1rem .8rem; border-left:3px solid #a2b8ac; overflow-wrap:anywhere }
    .burst summary .mix { display:block; margin:.15rem 0 0 1rem; font-size:.88rem }
    table { width:100%; border-collapse:collapse; font-size:.85rem }
    .scroll { overflow-x:auto }
    th,td { text-align:left; border-bottom:1px solid #c9d4cd; white-space:nowrap; padding:.5rem }
    th { background:#e6ebe5 }
    .calls td { vertical-align:top; font-variant-numeric:tabular-nums }
    .calls .invocation { width:100%; min-width:12rem; white-space:normal; overflow-wrap:anywhere }
    .invocation code { font-size:.93em; white-space:pre-wrap }
    .long-command { padding:0; border:0 }
    .long-command summary { padding:0 }
    .long-command summary code { margin:0 }
    .context-row { color:#39594e; background:#edf2ee }
    .context-row td[colspan] { white-space:normal; overflow-wrap:anywhere; border-left:2px solid #90ac9e }
    .context-row strong { font-weight:600; margin-right:.35rem }
    .settings-row th { padding:.45rem .5rem; color:#254b3c; white-space:normal }
    .long-note,.long-note summary { border:0; margin:0; padding:0 }
    .long-note[open] .preview { display:none }
    .complete { display:block; padding:.5rem .65rem; margin-top:.35rem; background:#e9ede9 }
    .elapsed,.intent { color:#4c6258 }
    .intent { padding-bottom:.2rem; font-style:italic }
    .target,.latency { display:inline-block; border-radius:.25rem; padding:0 .4rem; font-size:.93em }
    .target.game { color:#154e88; background:#dbeafe }
    .target.editor { color:#873f09; background:#ffead4 }
    .target.both { color:#64309a; background:#eee1fa }
    .target.auto { color:#424d52; background:#e6e9eb }
    .under10 { color:#175844; background:#dbeee3 }
    .under100 { color:#234e77; background:#deebf4 }
    .under1000 { color:#794008; background:#fbeacd }
    .over1000 { color:#852b36; background:#f6dce0 }
    .error { color:#852b36; font-weight:600 }
    .transcript { margin:.5rem 0; padding:.4rem; background:#eff2ee }
    .transcript li { margin:.4rem 0; white-space:pre-wrap }
    .command { display:block; white-space:pre-wrap }
    article p { white-space:pre-wrap }
    </style></head><body><main><header><h1>GDLI trace report</h1><div>Calls ${s.calls} · Bursts ${s.bursts} · Known chats ${s.threads}</div>
    <p class="meta">${esc(report.source)}${options.packetId ? ' · packet ' + aliasLabel(options.packetId) : ''}${report.thread ? ' · chat ' + aliasLabel(report.thread) : ''}${report.focus ? ' · pattern ' + aliasLabel(report.focus) : ''} · ${s.unattributed} calls without chat ID</p>
    ${matching.some(b => b.threadId && b.harness !== 'human' && !b.context) ? '<p class="meta">Include linked transcript excerpts with <code>gdli traces view --context' + (options.packetId ? ' --packet ' + esc(aliasFor(options.packetId)) : ' --source ' + esc(report.source)) + '</code>.</p>' : ''}
    ${Object.keys(s.harnesses).length ? '<div>Harnesses · ' + counts(s.harnesses) + '</div>' : ''}
    ${Object.keys(s.evalModes).length ? '<div>Eval modes · ' + counts(s.evalModes) + '</div>' : ''}</header>
    ${weeks ? '<section><h2>Weekly trends</h2><div class="scroll"><table><thead><tr><th>Week (UTC)</th><th>Calls</th><th>Known chats</th><th>Unattributed calls</th><th>Errors (% completed)</th><th>Unknown outcomes</th><th>Eval modes</th><th>Verb origin</th></tr></thead><tbody>' + weeks + '</tbody></table></div></section>' : ''}
    ${patterns ? '<section><h2>Recurring patterns</h2>' + patterns + '</section>' : ''}
    ${findingRows ? '<section><h2>Findings and revisions</h2>' + findingRows + '</section>' : ''}
    <section><h2>Bursts</h2>${report.bursts.map(burstDetail).join('') || '<p>No bursts in this selection.</p>'}
    ${report.omitted ? '<p class="meta">' + report.omitted + ' earlier bursts omitted. Increase <code>--limit</code> to include more.</p>' : ''}</section></main></body></html>`;
}

module.exports = { renderHtml };
