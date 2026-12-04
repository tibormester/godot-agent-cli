const { createHash } = require('node:crypto');
const { aliasFor, resolveAlias } = require('./trace-alias');
const { labelFor } = require('./trace-harness');

const IDLE_MS = 60_000;
const PLAYTEST_IDLE_MS = 15 * 60_000;
const SOURCES = ['development', 'test', 'review', 'experiment'];
const rows = Symbol('events');
const archive = Symbol('all matching bursts');
const window = Symbol('command page');
const segment = Symbol('burst metadata segment');

function ref(prefix, ...fields) {
  return prefix + '-' + createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 12);
}

function countBy(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return Object.fromEntries([...counts].sort(([a, n], [b, m]) => m - n || a.localeCompare(b)));
}

function start(event) { return Date.parse(event.at); }
function end(event) { return start(event) + event.durationMs; }
function chronological(a, b) { return start(a) - start(b) || a.id.localeCompare(b.id); }

// Only project the recorder's metadata. Future fields need an explicit opt-in here.
function displayEvent(e) {
  const value = {at: new Date(start(e)).toISOString(), durationMs: e.durationMs};
  if (e.reviewActivity === true) value.reviewActivity = true;
  for (const key of ['id', 'harness', 'gdliSession', 'playtestBoundary', 'threadId', 'toolCallId', 'source', 'verb', 'verbOrigin', 'cliVersion', 'projectRevision', 'target', 'outcome', 'stage', 'code', 'evalMode', 'intent']) {
    if (typeof e[key] === 'string') value[key] = e[key].replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
  }
  if (Object.hasOwn(e, 'command')) Object.defineProperty(value, 'command', {enumerable: true, get() {
    return e.command?.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
  }});
  const metadata = e.agentMetadata;
  if (metadata) Object.defineProperty(value, 'agentMetadata', {value:metadata, configurable:true});
  return value;
}

const settings = ['model', 'reasoning', 'variant'];

// Keep only changes in a burst's metadata. A page can then find its active
// settings in constant time without reopening a transcript or a raw event.
function captureSegments(burst, events) {
  const metadata = [], lastKnown = {};
  let changes = 0;
  for (const event of events) {
    const current = event.agentMetadata || {};
    const previous = metadata.at(-1);
    if (!previous || settings.some(key => current[key] !== previous[key])) {
      const next = {eventId:event.id};
      for (const key of settings) {
        if (typeof current[key] === 'string' && current[key]) {
          next[key] = current[key].replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 200);
        }
      }
      // Missing evidence is a display boundary, not a confirmed setting change.
      if (!previous || settings.some(key => next[key] !== previous[key])) {
        if (settings.some(key => next[key] && lastKnown[key] && next[key] !== lastKnown[key])) changes++;
        for (const key of settings) if (next[key]) lastKnown[key] = next[key];
        metadata.push(next);
      }
    }
    if (metadata.length > 1) event[segment] = metadata.length - 1;
  }
  const first = metadata[0];
  burst.header = {harness:burst.harness || (burst.threadId || burst.shellCalls ? 'codex' : 'unknown'),
    model:first.model || null, reasoning:first.reasoning || null, ...(first.variant && {variant:first.variant}), changes};
  Object.defineProperty(burst, 'metadata', {value:metadata});
}

function pageMetadata(burst, events) {
  const markers = [];
  let previous = 0;
  for (const event of events) {
    const index = event[segment] || 0;
    if (index === previous) continue;
    const {eventId, ...values} = burst.metadata[index];
    markers.push({eventId:event.id, ...values, ...(eventId !== event.id && {continued:true})});
    previous = index;
  }
  return markers;
}

function settingsLabel(harness, values) {
  const parts = [labelFor(harness)];
  if (harness !== 'human') {
    parts.push(values.model || 'model unknown');
    parts.push(values.reasoning ? values.reasoning + ' reasoning' : 'reasoning unknown');
    if (values.variant) parts.push('variant ' + values.variant);
  }
  return parts.join(' · ');
}

function headerLabel(burst) {
  const header = burst.header;
  const suffix = header.changes ? ' · ' + header.changes + (header.changes === 1 ? ' change' : ' changes') : '';
  return settingsLabel(header.harness, header) + suffix;
}

function callCount(count, noun = 'call') {
  return count + ' ' + noun + (count === 1 ? '' : 's');
}

function makeBurst(events, id) {
  events.sort(chronological);
  const first = events[0];
  const burst = {
    id: id || ref('B', first.id), at: first.at,
    durationMs: events.reduce((max, e) => Math.max(max, end(e)), 0) - start(first),
    threadId: first.threadId, harness: first.harness, gdliSession: first.gdliSession, source: first.source, count: events.length,
    shellCalls: new Set(events.map(e => e.toolCallId).filter(Boolean)).size,
    verbs: countBy(events.map(e => e.verb)), targets: countBy(events.map(e => e.target)),
    outcomes: countBy(events.map(e => e.outcome)), evalModes: countBy(events.map(e => e.evalMode).filter(Boolean))
  };
  burst.alias = aliasFor(burst.id);
  captureSegments(burst, events);
  const intents = events.map(e => e.intent).filter(Boolean);
  if (intents.length) {
    burst.intents = [...new Set(intents)];
    burst.labeledCalls = intents.length;
  }
  Object.defineProperty(burst, 'eventIds', {value: events.map(e => e.id)});
  Object.defineProperty(burst, 'verbOrigins', {value: new Map(events.filter(e => e.verbOrigin).map(e => [e.verb, e.verbOrigin]))});
  Object.defineProperty(burst, 'toJSON', {value() {
    const output = {...this};
    if (this.context) {
      const {evidence, timeline, ...summary} = this.context;
      output.context = summary;
      if (this.events) {
        const shells = new Set(this.events.map(e => e.toolCallId).filter(Boolean));
        // Preserve existing request and tool citations for scripts consuming expanded JSON.
        const samples = (evidence || []).filter(e => shells.has(e.toolCallId) && ['request', 'tool'].includes(e.kind));
        const notes = [...historyRows(this, this.events)].filter(row => row.anchorEventId);
        summary.evidence = [...samples, ...notes].sort((a, b) => a.line - b.line);
      }
    }
    if (!this.events && this.intents?.length > 2) {
      output.intents = this.intents.slice(0, 2);
      output.additionalIntents = this.intents.length - 2;
    }
    const verbs = Object.entries(this.verbs);
    if (verbs.length > 6) {
      output.verbs = Object.fromEntries(verbs.slice(0, 6));
      output.additionalVerbs = verbs.length - 6;
    }
    return output;
  }});
  burst[rows] = events;
  return burst;
}

// A long-running shell command may contain several invocations separated by idle time.
// Coalesce that known parent first. New captures identify the GDLI playtest
// even in a plain terminal. Older anonymous calls have no such grouping key.
function groupBursts(events) {
  const lanes = new Map();
  const generations = new Map();
  for (const e of events) {
    const session = e.gdliSession || 'default';
    const playtest = JSON.stringify([e.source, session]);
    let generation = generations.get(playtest) || 0;
    if (e.playtestBoundary === 'start') generation++;
    let caller = e.threadId;
    if (!caller && !e.gdliSession) caller = e.toolCallId || e.id;
    const laneId = JSON.stringify([e.source, session, e.harness || 'codex', caller || null, e.threadId ? 0 : generation]);
    generations.set(playtest, e.playtestBoundary === 'end' ? generation + 1 : generation);
    if (!lanes.has(laneId)) lanes.set(laneId, new Map());
    const lane = lanes.get(laneId);
    const shell = e.toolCallId || e.id;
    if (!lane.has(shell)) lane.set(shell, []);
    lane.get(shell).push(e);
  }
  const result = [];
  for (const lane of lanes.values()) {
    let burstEvents = [];
    let lastEnd = 0;
    for (const unit of lane.values()) {
      const begin = start(unit[0]);
      const fallback = unit[0].gdliSession && !unit[0].threadId;
      if (burstEvents.length && (begin - lastEnd > (fallback ? PLAYTEST_IDLE_MS : IDLE_MS) || begin < lastEnd)) {
        result.push(makeBurst(burstEvents));
        burstEvents = [];
      }
      for (const event of unit) burstEvents.push(event);
      lastEnd = unit.reduce((max, e) => Math.max(max, end(e)), 0);
    }
    if (burstEvents.length) result.push(makeBurst(burstEvents));
  }
  return result.sort(chronological);
}

function frozenBursts(events, groups) {
  const indexed = new Map(events.map(e => [e.id, e]));
  const result = [];
  for (const group of groups) {
    const members = [];
    const saved = new Map(Array.isArray(group.metadata) ? group.metadata.filter(m => m && typeof m.eventId === 'string').map(m => [m.eventId, m]) : []);
    let active;
    for (const id of group.eventIds) {
      if (saved.has(id)) active = saved.get(id);
      if (!indexed.has(id)) continue;
      const event = indexed.get(id);
      if (active) Object.defineProperty(event, 'agentMetadata', {value:active, configurable:true});
      members.push(event);
      indexed.delete(id);
    }
    if (members.length) result.push(makeBurst(members, group.id));
  }
  if (indexed.size) throw new Error('Evidence packet lacks burst membership for selected events');
  return result.sort(chronological);
}

// Keep UTC week boundaries independent of the machine rendering the report.
function weeklyTrends(events) {
  const weeks = new Map();
  for (const e of events) {
    const monday = new Date(e.at);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    const date = monday.toISOString().slice(0, 10);
    if (!weeks.has(date)) weeks.set(date, []);
    weeks.get(date).push(e);
  }
  return [...weeks].slice(-8).map(([week, calls]) => {
    const outcomes = countBy(calls.map(e => e.outcome));
    const errors = outcomes.error || 0;
    const completed = (outcomes.ok || 0) + errors;
    return {week, calls: calls.length, threads: new Set(calls.map(e => e.threadId).filter(Boolean)).size,
      unattributed: calls.filter(e => !e.threadId).length, errors, unknown: calls.length - completed,
      errorRate: completed ? errors / completed : null,
      evalModes: countBy(calls.map(e => e.evalMode).filter(Boolean)), verbOrigins: countBy(calls.map(e => e.verbOrigin || 'unknown'))};
  });
}

function findPatterns(bursts) {
  const table = new Map();
  function observe(burst, kind, parts, label) {
    const key = JSON.stringify([kind, ...parts]);
    if (!table.has(key)) table.set(key, {id: ref('P', key), kind, label, hits: 0, bursts: new Set(), threads: new Set()});
    const p = table.get(key);
    p.hits++;
    p.bursts.add(burst.id);
    if (burst.threadId) p.threads.add(burst.threadId);
  }
  for (const b of bursts) {
    let previous;
    let failedVerb;
    let failures = 0;
    for (const event of b[rows]) {
      // Avoid calling two concurrent operations a retry. Help is allowed between attempts.
      if (previous && (start(previous) === start(event) || end(previous) > start(event))) failedVerb = undefined;
      if (event.outcome === 'error') {
        const {verb, stage, code} = event;
        observe(b, 'error', [verb, stage, code], `${verb} · ${stage || 'unknown stage'} · ${code || 'error'}`);
        failures = failedVerb === verb ? failures + 1 : 1;
        failedVerb = verb;
      } else if (event.verb !== 'help' && event.verb !== 'verbs') {
        if (event.outcome === 'ok' && event.verb === failedVerb) {
          const size = failures > 2 ? '3+' : String(failures);
          observe(b, 'recovery', [failedVerb, size], `${failedVerb} · ${size} failed then succeeded`);
        }
        failedVerb = undefined;
      }
      if (previous && start(previous) < start(event) && end(previous) <= start(event) && previous.outcome === 'ok' && event.outcome === 'ok') {
        observe(b, 'sequence', [previous.verb, event.verb], `${previous.verb} → ${event.verb}`);
      }
      previous = event;
    }
  }
  return [...table.values()].filter(p => p.bursts.size > 1).sort((a, b) =>
    b.threads.size - a.threads.size || b.bursts.size - a.bursts.size || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)
  ).map(p => {
    const ids = [...p.bursts];
    const result = {id: p.id, alias: aliasFor(p.id), kind: p.kind, label: p.label, eventCount: p.hits, burstCount: ids.length,
      threadCount: p.threads.size, examples: ids.slice(-3)};
    Object.defineProperty(result, 'burstIds', {value: ids});
    return result;
  });
}

function prepareBursts(events, options) {
  const source = options.source || 'all';
  const seen = new Set();
  const filtered = [];
  for (const e of events) {
    if (!e || !e.id || !Number.isFinite(start(e)) || !Number.isFinite(e.durationMs) || e.durationMs < 0 || seen.has(e.id)) continue;
    if ((source !== 'all' && e.source !== source) || (options.thread && e.threadId !== options.thread)) continue;
    if (options.gdliSession && (e.gdliSession !== options.gdliSession || e.harness !== options.harness || e.threadId)) continue;
    seen.add(e.id);
    filtered.push(displayEvent(e));
  }
  filtered.sort(chronological);
  const bursts = options.groups ? frozenBursts(filtered, options.groups) : groupBursts(filtered);
  return {events: filtered, bursts};
}

function buildReport(events, options = {}) {
  const source = options.source || 'development';
  if (![...SOURCES, 'all'].includes(source)) throw new Error('Unknown trace source: ' + source);
  const limit = options.limit ?? 8;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Report limit must be a positive integer');
  const pageSize = options.rows ?? 20;
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('Rows must be a positive integer');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Offset must be a nonnegative integer');
  if (options.outcome !== undefined && !['ok', 'error', 'unknown'].includes(options.outcome)) {
    throw new Error('Unknown event outcome: ' + options.outcome);
  }
  const {events: filtered, bursts: all} = prepareBursts(events, {...options, source});
  const patterns = findPatterns(all);
  const focusId = options.focus && resolveAlias(options.focus, patterns.map(p => p.id), 'pattern in this selection');
  const focus = focusId && patterns.find(p => p.id === focusId);
  const focusedIds = focus && new Set(focus.burstIds);
  const matching = focusedIds ? all.filter(b => focusedIds.has(b.id)) : all;
  const known = matching.map(b => b.id);
  const selection = values => new Set((values || []).map(value => resolveAlias(value, known, 'burst in this selection')));
  const expand = selection(options.expand);
  const exclude = selection(options.exclude);
  const hide = selection(options.hide);
  const only = selection(options.only);
  const available = matching.filter(b => !hide.has(b.id) && (!only.size || only.has(b.id)));
  const recent = new Set(available.slice(-limit).map(b => b.id));
  const bursts = available.filter(b => recent.has(b.id) || expand.has(b.id) || only.has(b.id));
  for (const b of bursts) {
    if (!expand.has(b.id) || exclude.has(b.id)) continue;
    Object.assign(b, burstPage(b, options.outcome, offset, pageSize));
  }
  const selected = only.size || focus || hide.size ? available.flatMap(b => b[rows]).sort(chronological) : filtered;
  const visiblePatterns = hide.size ? findPatterns(available) : patterns;
  const report = {
    source, thread: options.thread, gdliSession: options.gdliSession, harness: options.harness, focus: focus?.id, outcome: options.outcome,
    summary: {calls: selected.length, bursts: available.length,
      threads: new Set(selected.map(e => e.threadId).filter(Boolean)).size,
      unattributed: selected.filter(e => !e.threadId).length,
      harnesses: countBy(selected.map(e => e.harness || (e.threadId || e.toolCallId ? 'codex' : 'unknown'))),
      outcomes: countBy(selected.map(e => e.outcome)),
      evalModes: countBy(selected.map(e => e.evalMode).filter(Boolean))},
    patterns: only.size ? [] : (focus ? visiblePatterns.filter(p => p.id === focus.id) : visiblePatterns.slice(0, 5)), bursts,
    omitted: available.length - bursts.length
  };
  if (options.trends) report.trends = weeklyTrends(selected);
  if (options.fullCommands) report.fullCommands = true;
  Object.defineProperty(report, 'allPatterns', {value: patterns});
  report[archive] = available;
  report[window] = {offset, pageSize};
  return report;
}

function eventRows(burst, outcome, matches) {
  const events = burst[rows] || burst.events || [];
  if (!outcome && !matches) return events;
  return events.filter(e => (!outcome || e.outcome === outcome) && (!matches || matches(e)));
}

function burstPage(burst, outcome, offset, pageSize, matches) {
  const eligible = eventRows(burst, outcome, matches);
  const events = eligible.slice(offset, offset + pageSize);
  const next = offset + events.length;
  return {events, metadataRows: pageMetadata(burst, events),
    eventPage: {offset, matched: eligible.length, nextOffset: next < eligible.length ? next : null}};
}

// Resolve the boundary against the entire shell call. Paging or filtering out its
// first/last invocation must never move an agent update onto a different command.
function* historyRows(burst, events) {
  const notes = burst.context?.timeline;
  if (!notes?.length || !events.length) { yield* events; return; }
  const shells = new Map();
  for (const event of eventRows(burst)) {
    if (!event.toolCallId) continue;
    if (!shells.has(event.toolCallId)) shells.set(event.toolCallId, {before: event.id});
    shells.get(event.toolCallId).after = event.id;
  }
  const placements = new Map();
  for (const note of notes) {
    const anchorEventId = shells.get(note.toolCallId)?.[note.position];
    if (!anchorEventId) continue;
    if (!placements.has(anchorEventId)) placements.set(anchorEventId, {before: [], after: []});
    placements.get(anchorEventId)[note.position].push({...note, anchorEventId});
  }
  for (const event of events) {
    const adjacent = placements.get(event.id);
    if (adjacent) yield* adjacent.before;
    yield event;
    if (adjacent) yield* adjacent.after;
  }
}

// Insert a segment heading ahead of the command and its adjacent public notes.
function* detailRows(burst, events) {
  const markers = burst.events === events ? burst.metadataRows : pageMetadata(burst, events);
  let i = 0;
  for (const row of historyRows(burst, events)) {
    if (markers?.[i]?.eventId === (row.anchorEventId || row.id)) yield {kind:'metadata', ...markers[i++]};
    yield row;
  }
}

function reportBursts(report, includeEarlier = false) {
  return includeEarlier && report[archive] ? report[archive] : report.bursts;
}

function mix(counts, max = 4) {
  const entries = Object.entries(counts);
  const fields = entries.slice(0, max).map(([name, n]) => n === 1 ? name : `${name} ×${n}`);
  if (entries.length > max) fields.push('+' + (entries.length - max) + ' more');
  return fields.join(', ');
}

// Preserve millisecond differences even when two adjacent calls begin minutes into a burst.
function duration(ms) {
  if (ms < 1000) return ms + 'ms';
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = +(ms % 60_000 / 1000).toFixed(3);
  const parts = [];
  if (hours) parts.push(hours + 'h');
  if (minutes) parts.push(minutes + 'm');
  if (seconds || !parts.length) parts.push(seconds + 's');
  return parts.join(' ');
}

function short(value, max) {
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

function rowCommand(e) {
  return e.command || (e.verb + ' · arguments unavailable');
}

function rowOutcome(e) {
  return (e.outcome === 'ok' ? ['ok'] : [e.outcome, e.stage, e.code]).filter(Boolean).join(' · ');
}

function hasDuration(e) {
  return !(e.outcome === 'unknown' && e.durationMs === 0);
}

function updateTime(at, base) {
  const elapsed = Date.parse(at) - base;
  return Number.isFinite(elapsed) ? (elapsed < 0 ? '−' : '+') + duration(Math.abs(elapsed)) : '';
}

function updateLabel(item, harness) {
  if (item.kind === 'request') return 'User request';
  return item.kind === 'reasoning_summary' ? labelFor(harness || 'codex') + ' reasoning summary' : 'Agent update';
}

function burstPurpose(b) {
  if (b.intents?.length) {
    const detail = [];
    if (b.intents.length > 1) detail.push('+' + (b.intents.length - 1) + ' more');
    if (b.labeledCalls < b.count) detail.push(b.labeledCalls + '/' + b.count + ' calls tagged');
    return short(b.intents[0], 110) + (detail.length ? ' (' + detail.join(', ') + ')' : '');
  }
  if (b.context?.matched) return short(b.context.summary, 110);
  return '';
}

function contextStatus(c) {
  const prefix = c.matched ? `${c.matched}/${c.calls} tool calls linked` : c.summary;
  return prefix + (c.reason ? ' · ' + c.reason : '');
}

function citationLabel(item) {
  if (typeof item.locator === 'string') return short(item.locator.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' '), 160);
  return Number.isInteger(item.line) ? 'line ' + item.line : '';
}

function excerptLabel(item, harness) {
  const label = {request: 'User request', commentary: 'Earlier agent update', tool: 'Tool', response: 'Following agent update', reasoning_summary: updateLabel(item, harness)}[item.kind] || 'Transcript';
  const location = citationLabel(item);
  return label + (location ? ' · ' + location : '');
}

function renderText(report) {
  const s = report.summary;
  const lines = [`${report.source} · Calls ${s.calls} · Bursts ${s.bursts} · Known chats ${s.threads} · Unattributed calls ${s.unattributed}`];
  if (Object.keys(s.harnesses).length) lines.push('Harnesses  ' + mix(s.harnesses));
  if (report.gdliSession) lines.push('GDLI session · ' + report.gdliSession);
  if (Object.keys(s.evalModes).length) lines.push('Eval modes  ' + mix(s.evalModes));
  for (const w of report.trends || []) {
    const rate = w.errorRate == null ? 'n/a' : (w.errorRate * 100).toFixed(1) + '%';
    lines.push(`Week ${w.week} UTC  ${w.calls} calls · ${w.threads} chats · ${w.unattributed} unattributed · ${w.errors} errors (${rate} of completed) · ${w.unknown} unknown · eval ${mix(w.evalModes) || 'none'} · origin ${mix(w.verbOrigins)}`);
  }
  for (const p of report.patterns) lines.push(`${p.alias}  ${p.label}  | ${p.burstCount} bursts, ${p.threadCount} known chats  | ${p.examples.map(aliasFor).join(',')}`);
  let clipped = false;
  for (const b of report.bursts) {
    const purpose = burstPurpose(b);
    lines.push(`${b.alias}  ${headerLabel(b)} · ${callCount(b.count)}  | ${b.at}  ${duration(b.durationMs)}${purpose ? '  | ' + purpose : ''}  | ${mix(b.verbs)}  | ${mix(b.targets)}  | ${mix(b.outcomes)}`);
    if (b.context && !b.context.matched) lines.push('  ' + contextStatus(b.context));
    if (b.events) {
      const p = b.eventPage;
      const match = report.outcome || 'all outcomes';
      const next = p.nextOffset === null ? '' : ` · next --offset ${p.nextOffset}`;
      const session = b.gdliSession ? ' · GDLI session=' + b.gdliSession : '';
      const tools = b.shellCalls ? ' · ' + callCount(b.shellCalls, 'distinct tool call') : '';
      lines.push(`  chat=${b.threadId ? aliasFor(b.threadId) : '?'}${session}${tools} · ${b.events.length} of ${p.matched} rows (${match}) · offset ${p.offset}${next}`);
      if (b.intents?.length === 1 && b.labeledCalls === b.count && purpose !== b.intents[0]) lines.push('  Intent · ' + b.intents[0]);
      if (b.context?.matched) {
        lines.push('  ' + labelFor(b.header.harness) + ' transcript · ' + contextStatus(b.context));
      }
    }
    let lastIntent;
    for (const e of detailRows(b, b.events || [])) {
      if (e.kind === 'metadata') {
        lines.push('  ' + settingsLabel(b.header.harness, e) + (e.continued ? ' (continued)' : ''));
        continue;
      }
      if (e.anchorEventId) {
        const at = updateTime(e.at, start(b));
        const location = citationLabel(e);
        lines.push('    ' + (at ? at + '  ' : '') + updateLabel(e, b.header.harness) + ' · ' + e.text + (location ? ' [' + location + ']' : ''));
        continue;
      }
      if (b.intents && (b.intents.length > 1 || b.labeledCalls < b.count) && e.intent !== lastIntent) lines.push('  Intent · ' + (e.intent || 'untagged'));
      lastIntent = e.intent;
      const command = rowCommand(e);
      const shown = report.fullCommands ? command : short(command, 140);
      if (shown !== command) clipped = true;
      lines.push(`  +${duration(start(e) - start(b))}  ${shown}  | ${e.target} · ${hasDuration(e) ? duration(e.durationMs) : 'duration unknown'} · ${rowOutcome(e)}`);
    }
  }
  if (clipped) lines.push('Show complete commands on this page with --full-commands');
  if (report.omitted) lines.push(`${report.omitted} earlier bursts omitted · increase --limit to list more`);
  if (report.bursts.some(b => !b.events)) lines.push('Drill down with --expand burst-name[,burst-name]' + (report.patterns.length ? ' or --focus pattern-name' : ''));
  return lines.join('\n');
}

function renderHtml(report, findings, options) {
  const {offset, pageSize} = report[window];
  return require('./trace-view').renderHtml(report, findings, options, burst => {
    const eligible = eventRows(burst, report.outcome);
    const events = burst.events || eligible.slice(offset, offset + pageSize);
    return {events, offset, pageSize, matched: eligible.length};
  });
}

module.exports = { prepareBursts, burstPage, buildReport, renderText, renderHtml, reportBursts, duration, rowCommand, rowOutcome, hasDuration, short, burstPurpose, contextStatus, citationLabel, excerptLabel, historyRows, detailRows, headerLabel, settingsLabel, callCount, updateTime, updateLabel };
