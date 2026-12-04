// Static HTML: native disclosures and fragment links also work in an offline file.
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}

function counts(entries) {
  const pairs = Object.entries(entries);
  const labels = pairs.slice(0, 4).map(([key, n]) => esc(key) + (n > 1 ? ' ×' + n : ''));
  if (pairs.length > 4) labels.push('+' + (pairs.length - 4) + ' more');
  return labels.join(', ');
}

function table(headers, rows) {
  const head = headers.map(name => `<th>${esc(name)}</th>`).join('');
  const body = rows.map(row => `<tr>${row.map(cell => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('');
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function renderHtml(report, findings = [], options = {}, matching, eventsFor) {
  const selectedIds = new Set(report.bursts.map(b => b.id));
  const availableIds = new Set(matching.map(b => b.id));
  function burstLink(id) {
    return availableIds.has(id) ? `<a href="#${esc(id)}">${esc(id)}</a>` : `<code>${esc(id)}</code>`;
  }
  function references(packetId, ids = []) {
    if (!packetId && !ids.length) return '';
    const exactSnapshot = packetId === options.packetId;
    const links = ids.map(id => exactSnapshot ? burstLink(id) : `<code>${esc(id)}</code>`).join(' · ');
    const command = 'gdli traces report' + (packetId ? ' --packet ' + packetId : '') + (ids.length ? ' --expand ' + ids.join(',') : '');
    return `<p class="refs">Evidence ${esc(packetId || '')} ${links}</p><code class="command">${esc(command)}</code>`;
  }
  function burstDetail(b) {
    const events = eventsFor(b).map(e => [
      e.at, [e.verb, e.evalMode].filter(Boolean).join(' · '), e.target,
      [e.outcome, e.stage, e.code].filter(Boolean).join(' · '), e.durationMs, e.toolCallId || '—', e.id
    ]);
    const details = table(['Start (UTC)', 'Command', 'Target', 'Result', 'ms', 'Shell call', 'Event'], events);
    const evidenceScope = options.packetId ? ' --packet ' + options.packetId : ' --source ' + report.source;
    const filter = report.outcome ? `<p>${events.length} of ${b.count} rows match ${esc(report.outcome)}.</p>
      <code class="command">gdli traces show ${esc(b.id)}${esc(evidenceScope)} --rows ${b.count}</code>` : '';
    return `<details class="burst"${b.events ? ' open' : ''}><summary><code>${esc(b.id)}</code><b>${counts(b.verbs)}</b><span>${b.count} calls · ${counts(b.targets)}</span><span>${counts(b.outcomes)}</span></summary>
      <div id="${esc(b.id)}" class="body"><p>${esc(b.at)} · ${esc(b.durationMs)} ms · ${esc(b.source)} · chat <code>${esc(b.threadId || 'unattributed')}</code></p>
      ${filter}${details}</div></details>`;
  }
  const patterns = report.patterns.map(p => `<article><b>${esc(p.label)}</b><span>${p.burstCount} bursts · ${p.threadCount} known chats</span><div>${p.examples.map(burstLink).join(' · ')}</div></article>`).join('');
  const findingRows = findings.map(f => {
    const revisions = f.revisions || [];
    const latest = revisions.at(-1);
    const correction = revisions.filter(r => r.kind === 'correction').at(-1);
    const lead = [correction, latest !== correction && latest].filter(Boolean).map(r =>
      `<span class="meta">${esc(r.kind)} · ${esc(r.note?.slice(0, 120))}</span>`).join(' ');
    const history = revisions.map(r => `<article><b>${esc(r.kind)}</b><span>${esc(r.at)} ${esc(r.by)}</span><p>${esc(r.note)}</p>
      ${r.packetId || r.burstIds?.length ? references(r.packetId || f.packetId, r.burstIds) : ''}</article>`).join('');
    return `<details><summary><code>${esc(f.id)}</code> <b>${esc(f.claim)}</b> ${lead}</summary><div class="body"><p>${esc(f.at)} ${esc(f.by)}</p>
      ${f.note ? '<p>' + esc(f.note) + '</p>' : ''}${references(f.packetId, f.burstIds)}${history}
      <p>Append a correction in the project and regenerate this report.</p><code class="command">gdli traces correct ${esc(f.id)} --note "Your correction"</code></div></details>`;
  }).join('');
  const weeks = (report.trends || []).map(w => `<tr><td>${w.week}</td><td>${w.calls}</td><td>${w.threads}</td><td>${w.unattributed}</td>
    <td>${w.errors} (${w.errorRate == null ? 'n/a' : (100 * w.errorRate).toFixed(1) + '%'})</td><td>${w.unknown}</td><td>${counts(w.evalModes) || '—'}</td><td>${counts(w.verbOrigins)}</td></tr>`).join('');
  const earlier = matching.filter(b => !selectedIds.has(b.id));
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
    table { width:100%; border-collapse:collapse; font-size:.85rem }
    .scroll { overflow-x:auto }
    th,td { text-align:left; border-bottom:1px solid #c9d4cd; white-space:nowrap; padding:.5rem }
    th { background:#e6ebe5 }
    .command { display:block; white-space:pre-wrap }
    article p { white-space:pre-wrap }
    .earlier { margin-top:1rem }
    </style></head><body><main><header><h1>GDLI trace report</h1><div>Calls ${s.calls} · Bursts ${s.bursts} · Known chats ${s.threads}</div>
    <p class="meta">${esc(report.source)}${options.packetId ? ' · packet ' + esc(options.packetId) : ''}${report.thread ? ' · chat ' + esc(report.thread) : ''}${report.focus ? ' · pattern ' + esc(report.focus) : ''} · ${s.unattributed} calls without chat ID</p>
    ${Object.keys(s.evalModes).length ? '<div>Eval modes · ' + counts(s.evalModes) + '</div>' : ''}</header>
    ${weeks ? '<section><h2>Weekly trends</h2><div class="scroll"><table><thead><tr><th>Week (UTC)</th><th>Calls</th><th>Known chats</th><th>Unattributed calls</th><th>Errors (% completed)</th><th>Unknown outcomes</th><th>Eval modes</th><th>Verb origin</th></tr></thead><tbody>' + weeks + '</tbody></table></div></section>' : ''}
    ${patterns ? '<section><h2>Recurring patterns</h2>' + patterns + '</section>' : ''}
    ${findingRows ? '<section><h2>Findings and revisions</h2>' + findingRows + '</section>' : ''}
    <section><h2>Bursts</h2>${report.bursts.map(burstDetail).join('') || '<p>No bursts in this selection.</p>'}
    ${earlier.length ? '<details class="earlier"><summary>Earlier bursts (' + earlier.length + ')</summary>' + earlier.map(burstDetail).join('') + '</details>' : ''}</section></main></body></html>`;
}

module.exports = { renderHtml };
