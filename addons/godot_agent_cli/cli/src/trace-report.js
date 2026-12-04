const { createHash } = require('node:crypto');

const IDLE_MS = 60_000;
const SOURCES = ['development', 'test', 'review', 'experiment'];
const rows = Symbol('events');
const archive = Symbol('all matching bursts');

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
  for (const key of ['id', 'threadId', 'toolCallId', 'source', 'verb', 'verbOrigin', 'cliVersion', 'target', 'outcome', 'stage', 'code', 'evalMode']) {
    if (typeof e[key] === 'string') value[key] = e[key].replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
  }
  return value;
}

function makeBurst(events, id) {
  events.sort(chronological);
  const first = events[0];
  const burst = {
    id: id || ref('B', first.id), at: first.at,
    durationMs: events.reduce((max, e) => Math.max(max, end(e)), 0) - start(first),
    threadId: first.threadId, source: first.source, count: events.length,
    shellCalls: new Set(events.map(e => e.toolCallId).filter(Boolean)).size,
    verbs: countBy(events.map(e => e.verb)), targets: countBy(events.map(e => e.target)),
    outcomes: countBy(events.map(e => e.outcome)), evalModes: countBy(events.map(e => e.evalMode).filter(Boolean))
  };
  Object.defineProperty(burst, 'eventIds', {value: events.map(e => e.id)});
  Object.defineProperty(burst, 'toJSON', {value() {
    const output = {...this};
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
// Coalesce that known parent first. Never infer a temporal link between anonymous callers.
function groupBursts(events) {
  const lanes = new Map();
  for (const e of events) {
    const laneId = JSON.stringify([e.source, e.threadId || null, e.threadId ? null : (e.toolCallId || e.id)]);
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
      if (burstEvents.length && (begin - lastEnd > IDLE_MS || begin < lastEnd)) {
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
    for (const id of group.eventIds) {
      if (!indexed.has(id)) continue;
      members.push(indexed.get(id));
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
    const result = {id: p.id, kind: p.kind, label: p.label, eventCount: p.hits, burstCount: ids.length,
      threadCount: p.threads.size, examples: ids.slice(-3)};
    Object.defineProperty(result, 'burstIds', {value: ids});
    return result;
  });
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
  const seen = new Set();
  const filtered = [];
  for (const e of events) {
    if (!e || !e.id || !Number.isFinite(start(e)) || !Number.isFinite(e.durationMs) || e.durationMs < 0 || seen.has(e.id)) continue;
    if ((source !== 'all' && e.source !== source) || (options.thread && e.threadId !== options.thread)) continue;
    seen.add(e.id);
    filtered.push(displayEvent(e));
  }
  filtered.sort(chronological);
  const all = options.groups ? frozenBursts(filtered, options.groups) : groupBursts(filtered);
  const patterns = findPatterns(all);
  const focus = options.focus ? patterns.find(p => p.id === options.focus) : undefined;
  if (options.focus && !focus) throw new Error('Unknown pattern in this selection: ' + options.focus);
  const focusedIds = focus && new Set(focus.burstIds);
  const matching = focusedIds ? all.filter(b => focusedIds.has(b.id)) : all;
  const expand = new Set(options.expand || []);
  const exclude = new Set(options.exclude || []);
  const hide = new Set(options.hide || []);
  const known = new Set(matching.map(b => b.id));
  for (const id of [...expand, ...exclude, ...hide]) {
    if (!known.has(id)) throw new Error('Unknown burst in this selection: ' + id);
  }
  const only = new Set(options.only || []);
  for (const id of only) if (!known.has(id)) throw new Error('Unknown burst in this selection: ' + id);
  const available = matching.filter(b => !hide.has(b.id) && (!only.size || only.has(b.id)));
  const recent = new Set(available.slice(-limit).map(b => b.id));
  const bursts = available.filter(b => recent.has(b.id) || expand.has(b.id) || only.has(b.id));
  for (const b of bursts) {
    if (!expand.has(b.id) || exclude.has(b.id)) continue;
    const eligible = eventRows(b, options.outcome);
    b.events = eligible.slice(offset, offset + pageSize);
    const next = offset + b.events.length;
    b.eventPage = {offset, matched: eligible.length, nextOffset: next < eligible.length ? next : null};
  }
  const selected = only.size || focus || hide.size ? available.flatMap(b => b[rows]).sort(chronological) : filtered;
  const visiblePatterns = hide.size ? findPatterns(available) : patterns;
  const report = {
    source, thread: options.thread, focus: focus?.id, outcome: options.outcome,
    summary: {calls: selected.length, bursts: available.length,
      threads: new Set(selected.map(e => e.threadId).filter(Boolean)).size,
      unattributed: selected.filter(e => !e.threadId).length,
      outcomes: countBy(selected.map(e => e.outcome)),
      evalModes: countBy(selected.map(e => e.evalMode).filter(Boolean))},
    patterns: only.size ? [] : (focus ? visiblePatterns.filter(p => p.id === focus.id) : visiblePatterns.slice(0, 5)), bursts,
    omitted: available.length - bursts.length
  };
  if (options.trends) report.trends = weeklyTrends(selected);
  Object.defineProperty(report, 'allPatterns', {value: patterns});
  report[archive] = available;
  return report;
}

function eventRows(burst, outcome) {
  const events = burst[rows] || burst.events || [];
  return outcome ? events.filter(e => e.outcome === outcome) : events;
}

function mix(counts, max = 4) {
  const entries = Object.entries(counts);
  const fields = entries.slice(0, max).map(([name, n]) => n === 1 ? name : `${name} ×${n}`);
  if (entries.length > max) fields.push('+' + (entries.length - max) + ' more');
  return fields.join(', ');
}

function duration(ms) {
  return ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + 's';
}

function renderText(report) {
  const s = report.summary;
  const lines = [`${report.source} · Calls ${s.calls} · Bursts ${s.bursts} · Known chats ${s.threads} · Unattributed calls ${s.unattributed}`];
  if (Object.keys(s.evalModes).length) lines.push('Eval modes  ' + mix(s.evalModes));
  for (const w of report.trends || []) {
    const rate = w.errorRate == null ? 'n/a' : (w.errorRate * 100).toFixed(1) + '%';
    lines.push(`Week ${w.week} UTC  ${w.calls} calls · ${w.threads} chats · ${w.unattributed} unattributed · ${w.errors} errors (${rate} of completed) · ${w.unknown} unknown · eval ${mix(w.evalModes) || 'none'} · origin ${mix(w.verbOrigins)}`);
  }
  for (const p of report.patterns) lines.push(`${p.id}  ${p.label}  | ${p.burstCount} bursts, ${p.threadCount} known chats  | ${p.examples.join(',')}`);
  for (const b of report.bursts) {
    lines.push(`${b.id}  ${duration(b.durationMs)}  ${b.count} calls  | ${mix(b.verbs)}  | ${mix(b.targets)}  | ${mix(b.outcomes)}`);
    if (b.events) {
      const p = b.eventPage;
      const match = report.outcome || 'all outcomes';
      const next = p.nextOffset === null ? '' : ` · next --offset ${p.nextOffset}`;
      lines.push(`  chat=${b.threadId || '?'} · ${b.events.length} of ${p.matched} rows (${match}) · offset ${p.offset}${next}`);
    }
    for (const e of b.events || []) lines.push(`  ${e.at}  ${e.id}  ${e.verb}  ${e.target}  ${e.outcome}  ${e.stage || ''} ${e.code || ''}  ${duration(e.durationMs)}  shell=${e.toolCallId || '?'}`.trimEnd());
  }
  if (report.omitted) lines.push(`${report.omitted} earlier bursts omitted · increase --limit to list more`);
  if (report.bursts.some(b => !b.events)) lines.push('Drill down with --expand B-id[,B-id]' + (report.patterns.length ? ' or --focus P-id' : ''));
  return lines.join('\n');
}

function renderHtml(report, findings, options) {
  return require('./trace-view').renderHtml(report, findings, options, report[archive] || report.bursts, b => eventRows(b, report.outcome));
}

module.exports = { buildReport, renderText, renderHtml };
