// Static HTML: native disclosures and fragment links also work in an offline file.
const fs = require('node:fs');
const path = require('node:path');
const { aliasFor } = require('./trace-alias');
const { labelFor } = require('./trace-harness');
const { duration, rowCommand, rowOutcome, hasDuration, short, burstPurpose, contextStatus, citationLabel, excerptLabel,
  detailRows, callCount, updateTime, updateLabel } = require('./trace-report');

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

function harnessBadge(harness) {
  const tone = ['codex', 'claude', 'opencode', 'pi'].includes(harness) ? harness : 'neutral';
  return `<span class="badge harness-${tone}">${esc(labelFor(harness))}</span>`;
}

// Only classify the explicit effort setting. Variants and model names can describe speed or routing.
function reasoningTone(value) {
  const level = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
    .replace(/^(?:reasoning|thinking)(?:level|effort)?/, '');
  if (/^(?:(?:x|extra|very|super)high|highest|max(?:imum)?|ultra)$/.test(level)) return 'peak';
  if (level === 'high') return 'high';
  if (/^(?:med(?:ium)?|moderate|balanced)$/.test(level)) return 'medium';
  if (/^(?:low|lowest|min(?:imal|imum)?|light)$/.test(level)) return 'low';
  return 'neutral';
}

function effortBadge(reasoning) {
  const label = reasoning ? reasoning + ' reasoning' : 'reasoning unknown';
  return `<span class="badge effort-${reasoningTone(reasoning)}">${esc(label)}</span>`;
}

function settingsHtml(harness, values) {
  const parts = [harnessBadge(harness)];
  if (harness !== 'human') {
    parts.push(esc(values.model || 'model unknown'), effortBadge(values.reasoning));
    if (values.variant) parts.push('variant ' + esc(values.variant));
  }
  if (values.changes) parts.push(callCount(values.changes, 'change'));
  return parts.join(' · ');
}

function commandCell(e, legacy, format = esc) {
  const command = legacy ? e.verb : rowCommand(e);
  const preview = short(command, 100);
  if (preview === command) return '<code>' + format(command, e) + '</code>';
  return `<details class="long-command"><summary title="Show complete command"><code>${format(preview, e)}</code></summary><code class="complete">${format(command, e)}</code></details>`;
}

function updateRow(note, base, harness) {
  const location = citationLabel(note);
  const label = `<strong title="${esc(labelFor(harness) + ' transcript' + (location ? ' · ' + location : ''))}">${esc(updateLabel(note, harness))}</strong>`;
  const preview = short(note.text, 160);
  const message = preview === note.text ? label + ' ' + esc(note.text) :
    `<details class="long-note"><summary>${label} <span class="preview">${esc(preview)}</span></summary><div>${esc(note.text)}</div></details>`;
  return `<tr class="context-row"><td class="elapsed">${esc(updateTime(note.at, base))}</td><td colspan="4">${message}</td></tr>`;
}

function eventTable(burst, events, options = {}) {
  const base = Date.parse(burst.at);
  const legacy = events.length && events.every(e => !e.command);
  let lastIntent;
  const body = [...detailRows(burst, events)].map(e => {
    if (e.kind === 'metadata') return `<tr class="settings-row"><th colspan="5">${settingsHtml(burst.header.harness, e)}${e.continued ? ' (continued)' : ''}</th></tr>`;
    if (e.anchorEventId) return updateRow(e, base, burst.header.harness);
    const target = ['game', 'editor', 'both'].includes(e.target) ? e.target : 'auto';
    const latency = e.durationMs < 10 ? 'under10' : e.durationMs < 100 ? 'under100' : e.durationMs < 1000 ? 'under1000' : 'over1000';
    const elapsed = hasDuration(e) ? `<span class="latency ${latency}" title="${e.durationMs} ms">${duration(e.durationMs)}</span>` : '<span title="Duration unknown">—</span>';
    const outcome = e.outcome === 'error' ? ' class="error"' : '';
    const mixed = burst.intents && (burst.intents.length > 1 || burst.labeledCalls < burst.count);
    const intent = mixed && e.intent !== lastIntent ? `<div class="intent">${esc(e.intent || 'Untagged')}</div>` : '';
    lastIntent = e.intent;
    if (options.formatCommand) {
      const result = ['ok', 'error', 'unknown'].includes(e.outcome) ? e.outcome : 'unknown';
      return `<tr><td class="elapsed">+${duration(Date.parse(e.at) - base)}</td>
        <td class="invocation">${intent}${commandCell(e, legacy, options.formatCommand)}</td>
        <td>${elapsed}</td><td><span class="badge result-${result}">${esc(rowOutcome(e))}</span></td>
        <td><span class="target ${target}">${esc(e.target)}</span></td></tr>`;
    }
    return `<tr><td class="elapsed">+${duration(Date.parse(e.at) - base)}</td><td class="invocation">${intent}${commandCell(e, legacy)}</td>
      <td><span class="target ${target}">${esc(e.target)}</span></td><td>${elapsed}</td><td${outcome}>${esc(rowOutcome(e))}</td></tr>`;
  }).join('');
  const headers = options.formatCommand ? ['Elapsed', 'Command', 'Duration', 'Result', 'Target'] : ['Elapsed', 'Command', 'Target', 'Duration', 'Result'];
  return `${legacy ? '<p class="meta">This recording contains command names only. Arguments are unavailable.</p>' : ''}<div class="scroll"><table class="calls"><thead><tr>${headers.map(label => '<th scope="col">' + label + '</th>').join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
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
    return `<details class="burst"${b.events ? ' open' : ''}><summary><b>${settingsHtml(b.header.harness, b.header)}</b> ${aliasLabel(b.id)} <span>${callCount(b.count)} · ${counts(b.targets)}</span> <span>${counts(b.outcomes)}</span><span class="mix">${purpose ? esc(purpose) + ' · ' : ''}${counts(b.verbs)}</span></summary>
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
    const outcome = entry => {
      if (entry.kind === 'guardrail' && entry.verdict) return '<p>Guardrail verdict · ' + esc(entry.verdict) + '</p>';
      if (entry.kind === 'decision' && entry.disposition) return '<p>Decision · ' + esc(entry.disposition) + '</p>';
      return '';
    };
    const history = revisions.map(r => `<article><b>${esc(r.kind)}</b><span>${esc(r.at)} ${esc(r.by)}</span><p>${esc(r.note)}</p>${outcome(r)}
      ${r.packetId || r.burstIds?.length ? references(r.packetId || f.packetId, r.burstIds) : ''}${savedContext(r)}</article>`).join('');
    return `<details><summary>${aliasLabel(f.id)} <b>${esc(f.claim)}</b> ${lead}</summary><div class="body"><p>${esc(f.at)} ${esc(f.by)}</p>
      ${f.note ? '<p>' + esc(f.note) + '</p>' : ''}${outcome(f)}${references(f.packetId, f.burstIds)}${savedContext(f)}${history}
      <p>Append a correction in the project and regenerate this report.</p><code class="command">gdli traces correct ${esc(aliasFor(f.id))} --note "Your correction"</code></div></details>`;
  }).join('');
  const weeks = (report.trends || []).map(w => `<tr><td>${w.week}</td><td>${w.calls}</td><td>${w.threads}</td><td>${w.unattributed}</td>
    <td>${w.errors} (${w.errorRate == null ? 'n/a' : (100 * w.errorRate).toFixed(1) + '%'})</td><td>${w.unknown}</td><td>${counts(w.evalModes) || '—'}</td><td>${counts(w.verbOrigins)}</td></tr>`).join('');
  const s = report.summary;
  const assets = path.join(__dirname, '../dashboard');
  const css = fs.readFileSync(path.join(assets, 'dashboard.css'), 'utf8');
  const icon = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(assets, 'gdli.svg')).toString('base64');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <title>GDLI trace report</title><link rel="icon" type="image/svg+xml" href="${icon}"><style>${css}</style>
    </head><body class="snapshot"><main class="shell"><header><div class="brand"><img src="${icon}" alt="" width="32" height="32"><strong>GDLI</strong><span>Offline report</span></div><h1>GDLI trace report</h1><div>Calls ${s.calls} · Bursts ${s.bursts} · Known chats ${s.threads}</div>
    <p class="meta">${esc(report.source)}${options.packetId ? ' · packet ' + aliasLabel(options.packetId) : ''}${report.thread ? ' · chat ' + aliasLabel(report.thread) : ''}${report.focus ? ' · pattern ' + aliasLabel(report.focus) : ''} · ${s.unattributed} calls without chat ID</p>
    ${matching.some(b => b.threadId && b.harness !== 'human' && !b.context) ? '<p class="meta">Include linked transcript excerpts with <code>gdli traces view --context' + (options.packetId ? ' --packet ' + esc(aliasFor(options.packetId)) : ' --source ' + esc(report.source)) + '</code>.</p>' : ''}
    ${Object.keys(s.harnesses).length ? '<div>Harnesses · ' + Object.entries(s.harnesses).map(([name, n]) => harnessBadge(name) + ' ×' + n).join(' · ') + '</div>' : ''}
    ${Object.keys(s.evalModes).length ? '<div>Eval modes · ' + counts(s.evalModes) + '</div>' : ''}</header>
    ${weeks ? '<section><h2>Weekly trends</h2><div class="scroll"><table><thead><tr><th>Week (UTC)</th><th>Calls</th><th>Known chats</th><th>Unattributed calls</th><th>Errors (% completed)</th><th>Unknown outcomes</th><th>Eval modes</th><th>Verb origin</th></tr></thead><tbody>' + weeks + '</tbody></table></div></section>' : ''}
    ${patterns ? '<section><h2>Recurring patterns</h2>' + patterns + '</section>' : ''}
    ${findingRows ? '<section><h2>Findings and revisions</h2>' + findingRows + '</section>' : ''}
    <section><h2>Bursts</h2>${report.bursts.map(burstDetail).join('') || '<p>No bursts in this selection.</p>'}
    ${report.omitted ? '<p class="meta">' + report.omitted + ' earlier bursts omitted. Increase <code>--limit</code> to include more.</p>' : ''}</section></main></body></html>`;
}

module.exports = {renderHtml, esc, harnessBadge, effortBadge, settingsHtml, eventTable, transcript};
