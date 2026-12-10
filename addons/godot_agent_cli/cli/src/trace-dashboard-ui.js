const {aliasFor} = require('./trace-alias');
const {burstPurpose, duration, callCount} = require('./trace-report');
const {esc, harnessBadge, effortBadge, settingsHtml, eventTable, transcript} = require('./trace-view');
const {commandColors} = require('./trace-dashboard-colors');
const {burstCommandGroups} = require('./trace-dashboard-catalog');
const {commandSelection} = require('./trace-dashboard-query');
const time = require('../dashboard/dashboard-time');
const {groupTimeline} = require('./trace-sessions');

const harnessNames = {codex:'Codex', claude:'Claude Code', opencode:'OpenCode', pi:'Pi', human:'GDLI session', unknown:'Unidentified harness'};
const outcomeNames = {ok:'Successful', error:'Errors', unknown:'Unknown'};

function url(path, params = {}) {
  const search = new URLSearchParams();
  for (const [key, values] of Object.entries(params)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== undefined && value !== null && value !== false && value !== '') search.append(key, value === true ? '1' : String(value));
    }
  }
  const query = search.toString();
  return path + (query ? '?' + query : '');
}

function layout({project, title, active, body, consolePanel = '', embedded = false}) {
  const links = [['/', 'Overview'], ['/sessions', 'Sessions'], ['/bursts', 'Bursts'], ['/reviews', 'Reviews'], ['/evolution', 'Evolution'], ['/benchmarks', 'Benchmarks'], ['/docs', 'Documentation']];
  const nav = links.map(([path, name]) => {
    const selected = [path, name.toLowerCase()].includes(String(active).toLowerCase());
    return `<a href="${path}"${selected ? ' aria-current="page"' : ''}>${name}</a>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(title)} · ${esc(project)} · GDLI</title><link rel="icon" href="/assets/gdli.svg" type="image/svg+xml">
    <link rel="stylesheet" href="/assets/dashboard.css"><script src="/assets/dashboard-time.js" defer></script><script src="/assets/dashboard-controls.js" defer></script><script src="/assets/dashboard.js" defer></script><script src="/assets/dashboard-console.js" defer></script><script src="/assets/dashboard-evolution.js" defer></script><script src="/assets/dashboard-evaluator-settings.js" defer></script><script src="/assets/dashboard-benchmarks.js" defer></script></head><body${embedded ? ' class="embedded-burst"' : ''}>
    <a class="skip" href="#main">Skip to content</a>
    ${embedded ? '' : `<header class="app-header"><div class="shell mast"><a class="brand" href="/"><img src="/assets/gdli.svg" width="32" height="32" alt=""><strong>GDLI</strong></a><span class="project" title="Godot project">${esc(project)}</span></div>
    <nav class="shell primary-nav" aria-label="Main navigation">${nav}</nav></header>`}
    <main id="main" class="shell" tabindex="-1">${body}</main>${embedded ? '' : consolePanel}</body></html>`;
}

function pager(path, q, matched, shown, noun = 'rows', position = 'bottom') {
  const offset = Number(q.offset) || 0, size = Number(q.rows) || 50;
  function control(label, next, enabled) {
    if (!enabled) return `<span class="button disabled" aria-disabled="true">${label}</span>`;
    return `<a data-page class="button secondary" href="${esc(url(path, {...q, offset:next, refresh:undefined}))}">${label}</a>`;
  }
  const range = shown ? (offset + 1).toLocaleString('en-US') + '–' + (offset + shown).toLocaleString('en-US') : '0';
  return `<nav class="pager" aria-label="${esc(noun)} pagination, ${esc(position)}"><span class="page-count">${range} of ${matched.toLocaleString('en-US')} ${esc(noun)}</span><div>
    ${control('Previous', Math.max(0, offset - size), offset > 0)}${control('Next', offset + size, offset + shown < matched && shown > 0)}</div></nav>`;
}

function timeLabel(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Unknown';
  const stamp = date.toISOString();
  return `<time datetime="${stamp}" title="${stamp}">${time.label(date.getTime())}</time>`;
}

function selectField(name, label, options, value) {
  const choices = Object.entries(options).map(([key, caption]) =>
    `<option value="${esc(key)}"${key === String(value ?? '') ? ' selected' : ''}>${esc(caption)}</option>`).join('');
  return `<label><span id="filter-${name}">${label}</span><select name="${name}" aria-labelledby="filter-${name}">${choices}</select></label>`;
}

function scopeLink(path, q, label, css = '') {
  return `<a class="${css}" href="${esc(url(path, q))}">${label}</a>`;
}

function burstTable(bursts, q = {}) {
  const body = bursts.map(b => {
    const detail = {includeReview:q.includeReview, harness:q.harness, from:q.from, to:q.to, outcome:q.outcome,
      packet:q.packet, id:b.id, rows:q.rows};
    const errors = b.outcomes?.error || 0;
    const at = Date.parse(b.at);
    return `<tr data-burst-row data-at="${at}" data-end="${at + b.durationMs}" data-harness="${esc(b.header.harness)}" data-outcomes="${esc(Object.keys(b.outcomes).join(' '))}"${b.reviewActivity ? ' data-review' : ''}>
      <td><div>${scopeLink('/burst', detail, esc(b.alias || aliasFor(b.id)), 'burst-name')}${b.reviewActivity ? '<span class="review-marker">Review</span>' : ''}</div>
      <span class="row-sub">${esc(burstPurpose(b) || Object.keys(b.verbs || {}).slice(0, 3).join(', '))}</span></td>
      <td>${harnessBadge(b.header.harness)} ${b.header.harness === 'human' ? '' : effortBadge(b.header.reasoning)}<span class="row-sub">${esc(b.header.model || (b.header.harness === 'human' ? '' : 'Model unknown'))}</span></td>
      <td data-label="Calls" class="number">${esc(b.count)}</td>
      <td data-label="Errors" class="number">${errors ? scopeLink('/burst', {...detail, outcome:'error'}, esc(errors), 'error') : '<span class="muted">0</span>'}</td>
      <td data-label="Started">${timeLabel(b.at)}</td></tr>`;
  }).join('');
  return `<div class="table-scroll" data-burst-table${bursts.length ? '' : ' hidden'}><table class="data-table burst-list"><thead><tr><th scope="col">Burst</th><th scope="col">Agent settings</th><th scope="col" class="number">Calls</th><th scope="col" class="number">Errors</th><th scope="col">Started</th></tr></thead><tbody>${body}</tbody></table></div>
    <p class="empty" data-burst-empty${bursts.length ? ' hidden' : ''}>No bursts match this selection.</p>`;
}

function liveScope(q) {
  const {from, to, harness, outcome, includeReview} = q;
  return {from, to, harness, outcome, includeReview};
}

function dateField(name, title, value, at) {
  const [day, clock] = time.iso(at).split('T');
  const [hour, minute] = clock.split(':');
  return `<div class="date-time" data-date-time data-fallback="${day}T${clock}">
    <label for="filter-${name}">${title}</label>
    <div class="date-input"><input type="text" id="filter-${name}" name="${name}" data-date-text value="${esc(value)}" placeholder="${esc(time.label(at))}" aria-describedby="trace-time-help" maxlength="32" autocomplete="off" spellcheck="false">
      <button type="button" class="calendar-toggle" aria-label="Choose ${title.toLowerCase()} date and time" data-calendar-toggle aria-controls="${name}-calendar" aria-expanded="false">
        <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="14" height="12" rx="2"/><path d="M6 3v4m8-4v4M3 9h14"/></svg>
      </button></div>
    <div class="date-editor" id="${name}-calendar" data-date-editor hidden>
      <label>Date<input type="date" data-date-part="day" value="${day}"></label>
      <label>Hour<input type="text" data-date-part="hour" value="${hour}" inputmode="numeric" maxlength="2" autocomplete="off"></label>
      <label>Minute<input type="text" data-date-part="minute" value="${minute}" inputmode="numeric" maxlength="2" autocomplete="off"></label>
    </div></div>`;
}

function traceFilters(path, q, range) {
  return `<form class="filters live-filters" method="get" action="${path}" data-filter-delay="2000">
    ${selectField('harness','Harness',{'':'All harnesses', ...harnessNames},q.harness)}
    ${selectField('outcome','Outcome',{'':'All outcomes', ...outcomeNames},q.outcome)}
    ${dateField('from', 'From', q.from, range.start)}${dateField('to', 'Through', q.to, range.through)}
    ${q.rows && q.rows !== 50 && ['/bursts', '/sessions'].includes(path) ? `<input type="hidden" name="rows" value="${q.rows}">` : ''}
    <label class="review-toggle" title="Include calls made during the GDLI review cycle"><input type="checkbox" name="includeReview" value="1"${q.includeReview ? ' checked' : ''}>Include review activity</label>
    <span class="filter-hint" id="trace-time-help">Blank fields show the last 24 hours. Enter a time like Dec 04, 14:30 and add a year if needed.</span>
    <span class="filter-status" data-filter-status role="status"><span class="spinner" aria-hidden="true"></span><span data-filter-message></span></span>
    </form>`;
}

function overviewPage(data, status, q, evolutionProgress = '') {
  const scope = liveScope(q);
  const totalErrorUrl = data.errorBurst ? url('/burst', {...scope, id:data.errorBurst, outcome:'error'}) : url('/bursts', {...scope, outcome:'error'});
  const browse = esc(url('/bursts', scope));
  const issues = Array.isArray(status.errors) ? status.errors : [];
  return `<div class="page-head compact-head overview-heading"><h1>Overview</h1>
    <section class="capture-summary" aria-labelledby="capture-health" data-filter-summary>
      <div class="capture-state"><h2 id="capture-health">Capture health</h2><span>Recording ${status.enabled ? 'on' : 'off'}</span>
      <span>Parameters ${status.captureParameters ? 'on' : 'off'}</span>
      <span class="${issues.length ? 'error' : ''}" title="${issues.length ? 'Run gdli traces status for details' : 'Recording issues'}">${callCount(issues.length, 'issue')}</span></div>
      <div class="capture-counts"><span><strong>${data.calls.toLocaleString('en-US')}</strong> Recorded calls</span>
        <a href="${browse}"><strong>${data.total.toLocaleString('en-US')}</strong> Bursts</a>
        <a href="${esc(totalErrorUrl)}"><strong class="${data.errors ? 'error' : ''}">${data.errors.toLocaleString('en-US')}</strong> Failed calls</a></div>
    </section></div>${evolutionProgress}${traceFilters('/', q, data.range)}
    <section class="panel" data-filter-results><div class="section-head"><h2>Recent sessions</h2><a href="${esc(url('/sessions', scope))}">Browse sessions</a></div>${sessionTable(data.sessions?.sessions || [], scope)}</section>`;
}

function burstsPage(data, q) {
  return `<div class="page-head compact-head"><h1>Bursts</h1></div>${traceFilters('/bursts', q, data.range)}
    <section class="panel" data-filter-results aria-label="Matching bursts">${burstTable(data.bursts, q)}${pager('/bursts', {...q, offset:data.offset, rows:data.rows}, data.matched, data.bursts.length, 'bursts')}</section>`;
}

function durationLabel(ms) {
  const short = ms > 0 && ms < 1000 ? '<1s' : duration(Math.floor(ms / 1000) * 1000).replace(/^0ms$/, '0s');
  return `<span title="${esc(duration(ms))} (${ms} ms)">${esc(short)}</span>`;
}

function commandCheckboxes(paths, enabled) {
  const tree = new Map();
  for (const path of paths) {
    let level = tree;
    for (const word of path.split(' ')) {
      if (!level.has(word)) level.set(word, new Map());
      level = level.get(word);
    }
  }
  function render(level, parent, id) {
    return `<ul class="command-filter-tree" role="list"${id ? ` id="${id}"` : ''}>${Array.from(level, ([word, children]) => {
      const path = parent ? parent + ' ' + word : word;
      const childId = children.size ? 'command-children-' + Buffer.from(path).toString('base64url') : '';
      const toggle = childId ? `<button type="button" class="command-filter-toggle" data-command-toggle="${esc(path)}" aria-label="Subcommands of ${esc(path)}" aria-controls="${childId}" aria-expanded="true" hidden></button>` : '';
      return `<li><div class="command-filter-row"><label><input type="checkbox" name="command" value="${esc(path)}" data-command-parent="${esc(parent)}" aria-label="${esc(path)}"${enabled(path) ? ' checked' : ''}>${esc(word)}</label>${toggle}</div>${childId ? render(children, path, childId) : ''}</li>`;
    }).join('')}</ul>`;
  }
  return render(tree, '');
}

function advancedCallFilters(burst, q, registry) {
  const {rules, enabled} = commandSelection(q);
  const selectedTargets = new Set(q.target);
  const targets = [['game','Game'], ['editor','Editor']];
  const active = Number(q.minDurationMs !== undefined || q.maxDurationMs !== undefined) +
    Number(Boolean(selectedTargets.size)) + Number(Boolean(rules.size));
  const groups = burstCommandGroups(burst, registry, rules.keys());
  const commands = Array.from(groups, ([module, paths]) => {
    const open = [...rules.keys()].some(path => paths.includes(path));
    return `<details class="command-filter-group" data-command-group="${esc(module)}"${open ? ' open' : ''}>
      <summary>${esc(module || 'Core commands')}</summary>${commandCheckboxes(paths, enabled)}</details>`;
  }).join('');
  return `<details class="advanced-filters"${active ? ' open' : ''}>
    <summary class="button secondary">Advanced filters <span class="filter-count" data-advanced-count${active ? '' : ' hidden'}>${active}</span></summary>
    <div class="advanced-fields">
      <fieldset><legend>Duration (ms)</legend><div class="duration-bounds">
        <input type="number" name="minDurationMs" aria-label="Minimum duration in milliseconds" min="0" step="any" value="${esc(q.minDurationMs)}" placeholder="Any">
        <span aria-hidden="true">≤ duration ≤</span>
        <input type="number" name="maxDurationMs" aria-label="Maximum duration in milliseconds" min="0" step="any" value="${esc(q.maxDurationMs)}" placeholder="Any">
      </div></fieldset>
      <fieldset><legend>Targets</legend>
        <div class="target-options">${targets.map(([value, label]) => `<label><input class="visually-hidden" type="checkbox" name="target" value="${value}"${selectedTargets.has(value) ? ' checked' : ''}>${label}</label>`).join('')}</div>
      </fieldset>
      <fieldset data-call-filter-options="commands"><legend>Commands</legend>
        <div class="command-filter-search" hidden><input type="search" data-command-search aria-label="Search commands" placeholder="Search commands…" autocomplete="off" spellcheck="false"></div>
        <div class="command-filter-groups">${commands}<p class="command-filter-empty" data-command-empty role="status" hidden>No commands match your search.</p></div>
      </fieldset>
    </div></details>`;
}

function burstPage(data, q, transcriptLinks = [], {palette, registry = []} = {}) {
  const b = data.burst, events = b.events || [];
  const page = {...q, id:b.id, version:data.version, offset:data.offset, rows:data.rows, refresh:undefined};
  const back = q.packet ? scopeLink('/packet', {id:q.packet}, 'Evidence packet') :
    data.session ? scopeLink('/sessions', liveScope(q), 'Sessions') + ' / ' + scopeLink('/session', {...liveScope(q), id:data.session.id}, esc(data.session.title)) :
    scopeLink('/bursts', liveScope(q), 'Bursts');
  const publication = q.packet ? ' · Frozen evidence' : b.reviewActivity ? ' · Review activity' : '';
  const contextLink = b.threadId ? scopeLink('/burst', {...page, context:!q.context}, q.context ? 'Hide excerpts' : 'Show transcript', 'button secondary') : '';
  const raw = transcriptLinks.map((link, i) => `<a class="button secondary" href="${esc(url('/transcript', {token:link.token}))}" title="${esc(link.location)}" download>${link.kind === 'opencode' ? 'Download OpenCode session' : 'Download raw transcript'}${transcriptLinks.length > 1 ? ' ' + (i + 1) : ''}</a>`).join('');
  const hidden = ['id','packet','harness','version','context','from','to','includeReview','embed'].filter(key => page[key]).map(key =>
    `<input type="hidden" name="${key}" value="${esc(page[key] === true ? 1 : page[key])}">`).join('');
  const jump = (id, name) => id ? scopeLink('/burst', {...page, id, offset:0, version:undefined}, name, 'button secondary') :
    `<span class="button disabled" aria-disabled="true">${name}</span>`;
  const outcomes = ['ok', 'error', 'unknown'].filter(key => b.outcomes[key]).map(key => {
    const count = b.outcomes[key];
    const label = key === 'error' ? callCount(count, 'error') : count + ' ' + key;
    return `<span class="badge result-${key}">${esc(label)}</span>`;
  }).join('');
  const colors = commandColors(palette);
  const commandCounts = Object.entries(b.verbs).map(([verb, count]) =>
    `<span class="command-count" data-command-count><code>${colors.tag(verb, b.verbOrigins.get(verb))}</code> ×${count}</span>`).join('');
  return `<div class="burst-detail"><nav class="breadcrumbs" aria-label="Breadcrumb">${back}</nav>
    <div class="page-head compact-head"><div><h1>${esc(b.alias || aliasFor(b.id))}</h1>
    <p class="meta">${timeLabel(b.at)} · ${durationLabel(b.durationMs)}${publication} · ${settingsHtml(b.header.harness, b.header)}</p></div>
    <nav class="burst-nav" data-burst-nav aria-label="Chronological burst navigation">${jump(data.previousBurst, '← Previous burst')}${jump(data.nextBurst, 'Next burst →')}</nav></div>
    ${burstPurpose(b) ? '<p class="burst-purpose">' + esc(burstPurpose(b)) + '</p>' : ''}
    <section class="panel">
    <form class="call-filters filters" action="/burst" method="get" data-filter-delay="500">${hidden}
      ${selectField('outcome','Outcome',{'':'All outcomes', ...outcomeNames}, q.outcome)}
      ${selectField('rows','Page size',Object.fromEntries([...new Set([25,50,100,200,page.rows])].sort((a,b)=>a-b).map(n=>[n,n])),page.rows)}
      ${advancedCallFilters(b, q, registry)}
      <noscript><button class="button secondary" type="submit">Filter calls</button></noscript>
      <div class="burst-tools" data-burst-actions>${contextLink}${raw}</div>
      <span class="filter-status" data-filter-status role="status"><span class="spinner" aria-hidden="true"></span><span class="visually-hidden" data-filter-message></span></span></form>
    <div data-filter-results>
    <div class="burst-counts"><strong>${esc(callCount(b.count))}</strong>${outcomes}<div class="command-counts" data-command-counts aria-label="Command totals">
      ${commandCounts}<button type="button" class="command-more" data-command-more aria-expanded="false" hidden></button></div></div>
    ${data.versionExpired ? '<p class="notice">The previous grouping expired. This page shows the current archive.</p>' : ''}
    ${events.length > 15 && data.matched > data.rows ? pager('/burst', page, data.matched, events.length, 'calls', 'top') : ''}
    ${transcript(b.context, undefined, b.header.harness, events)}
    ${events.length ? eventTable(b,events,{formatCommand:colors.invocation}) : '<p class="empty">No calls match this selection.</p>'}
    ${pager('/burst',page,data.matched,events.length,'calls')}</div></section></div>`;
}

function sessionTable(sessions, scope = {}) {
  if (!sessions.length) return '<p class="empty">No sessions match this selection.</p>';
  return `<div class="table-scroll"><table class="data-table"><thead><tr><th>Session</th><th>Bursts</th><th>Calls</th><th>GDLI errors</th><th>Latest GDLI activity</th></tr></thead><tbody>${sessions.map(s => `<tr>
    <td>${scopeLink('/session', {...scope, id:s.id, offset:0}, esc(s.title), 'burst-name')}<span class="row-sub">${harnessBadge(s.harness)}${s.threadId ? ' · One chat across playtests and idle gaps' : ' · Chat identity unavailable'}</span></td>
    <td>${s.bursts.length}</td><td>${s.count}</td><td>${s.errors}</td><td>${timeLabel(s.through)}</td></tr>`).join('')}</tbody></table></div>`;
}

function sessionsPage(data, q) {
  return `<div class="page-head compact-head"><h1>Sessions</h1></div>${traceFilters('/sessions', q, data.range)}
    <section class="panel" data-filter-results>${sessionTable(data.sessions, q)}${pager('/sessions', {...q, offset:data.offset, rows:data.rows}, data.matched, data.sessions.length, 'sessions')}</section>`;
}

function sessionPage(data, q, transcriptLinks = []) {
  const s = data.session;
  const page = {...liveScope(q), id:s.id, offset:data.offset, rows:data.rows};
  const raw = transcriptLinks.map(link => `<a class="button secondary" href="${esc(url('/transcript', {token:link.token}))}" download>Download raw transcript</a>`).join('');
  const startedAt = data.startedAt || [s.at, ...data.timeline.map(item => item.at)].filter(Boolean).sort()[0];
  function elapsed(at) {
    if (!Number.isFinite(Date.parse(at))) return '';
    const ms = Math.max(0, Date.parse(at) - Date.parse(startedAt));
    return `<time datetime="${esc(at)}" title="${esc(at)}">+${esc(duration(Math.floor(ms / 1000) * 1000).replace(/^0ms$/, '0s'))}</time>`;
  }
  function message(item) {
    const speaker = item.kind === 'request' ? 'User' : 'Assistant';
    return `<details open class="session-message ${item.kind === 'request' ? 'user-message' : 'assistant-message'}"><summary><strong>${speaker}</strong>${elapsed(item.at)}</summary><div class="session-message-text">${esc(item.text)}</div></details>`;
  }
  const history = data.timeline.flatMap(item => item.type === 'conversation' ? [item] : groupTimeline([item])).map(item => {
    if (item.type === 'burst') {
      const b = item.burst;
      const href = url('/burst', {id:b.id, includeReview:q.includeReview});
      const inline = url('/burst', {id:b.id, includeReview:q.includeReview, embed:true});
      return `<li class="session-burst" id="session-${esc(b.id)}"><details data-inline-burst><summary><strong>Command burst · ${esc(b.alias)}</strong>${elapsed(b.at)}<span class="session-burst-count">${esc(callCount(b.count))} · ${b.outcomes.error || 0} errors</span></summary>
        <div class="inline-burst-body"><div class="inline-burst-tools"><a href="${esc(href)}" target="_blank" rel="noopener">Open burst page ↗</a></div><iframe data-burst-src="${esc(inline)}" title="Command burst ${esc(b.alias)}" hidden></iframe><noscript><a href="${esc(href)}">View burst details</a></noscript></div></details></li>`;
    }
    const messages = item.messages || [];
    const label = messages.length + (messages.length === 1 ? ' message' : ' messages');
    return `<li class="session-conversation"><details open data-conversation-group><summary><strong>Conversation · ${label}</strong><span>${elapsed(messages[0]?.at)}${messages.length > 1 ? ' – ' + elapsed(messages.at(-1)?.at) : ''}</span></summary><div class="session-messages">${messages.map(message).join('')}</div></details></li>`;
  }).join('');
  return `<nav class="breadcrumbs" aria-label="Breadcrumb">${scopeLink('/sessions', liveScope(q), 'Sessions')}</nav>
    <div class="page-head compact-head session-heading"><div><h1>${esc(s.title)}</h1><p class="meta">${harnessBadge(s.harness)} · ${esc(callCount(s.bursts.length, 'burst'))} · ${esc(callCount(s.count))} · ${esc(callCount(s.errors, 'GDLI error'))}</p></div>${raw}</div>
    <div class="session-tools"><button type="button" class="button secondary" data-conversation-collapse>Collapse conversations</button><button type="button" class="button secondary" data-conversation-expand>Expand conversations</button><span class="muted">Times from chat start · Error counts are GDLI commands</span></div>
    ${data.contextStatus !== 'available' ? '<p class="notice">The local conversation transcript is unavailable. Command bursts remain accessible.</p>' : ''}
    <section class="panel" data-filter-results aria-label="Session conversation">${pager('/session', page, data.matched, data.timeline.length, 'sections', 'top')}
      <ol class="session-timeline">${history}</ol>${pager('/session', page, data.matched, data.timeline.length, 'sections')}</section>`;
}

module.exports = {layout, overviewPage, burstsPage, burstPage, burstTable, sessionsPage, sessionPage, sessionTable, timeLabel, esc, url, pager};
