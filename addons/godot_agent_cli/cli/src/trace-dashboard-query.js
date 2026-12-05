const {randomUUID} = require('node:crypto');
const archive = require('./trace-archive');
const {cutoffDay, readReportEvents} = require('./trace-store');
const {sourceRevision} = require('./trace-index');
const {prepareBursts, burstPage, hasDuration} = require('./trace-report');
const {aliasFor, resolveAlias} = require('./trace-alias');
const {sessionId, groupSessions, attachTitles, sessionTimeline, groupTimeline} = require('./trace-sessions');
const time = require('../dashboard/dashboard-time');

const newestFirst = (a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id);
const reviewActivity = event => event.source === 'review' || event.reviewActivity === true;

function keepRecent(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function pageOptions(query) {
  const rows = query.rows ?? 50, offset = query.offset ?? 0;
  if (!Number.isSafeInteger(rows) || rows < 1 || rows > 200) throw new Error('Page size must be between 1 and 200');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Offset must be a nonnegative integer');
  if (query.outcome && !['ok', 'error', 'unknown'].includes(query.outcome)) throw new Error('Unknown outcome');
  return {rows, offset};
}

function filterError(message) {
  return Object.assign(new Error(message), {statusCode:400});
}

function durationBound(value, label) {
  if (value === undefined || value === '') return undefined;
  const bound = Number(value);
  if (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(String(value)) || bound < 0 || bound > Number.MAX_SAFE_INTEGER) {
    throw filterError(label + ' must be a nonnegative number of milliseconds.');
  }
  return bound;
}

function commandSelection(query) {
  const rules = new Map();
  for (const path of [].concat(query.command || [])) rules.set(path, true);
  for (const path of [].concat(query.excludeCommand || [])) rules.set(path, false);
  const cache = new Map();
  function enabled(path) {
    if (!cache.has(path)) {
      const split = path.lastIndexOf(' ');
      cache.set(path, rules.get(path) ?? (split !== -1 && enabled(path.slice(0, split))));
    }
    return cache.get(path);
  }
  return {rules, enabled};
}

function callFilter(query) {
  const min = durationBound(query.minDurationMs, 'Minimum duration');
  const max = durationBound(query.maxDurationMs, 'Maximum duration');
  if (min > max) throw filterError('Minimum duration must be at most the maximum duration.');
  const hasBounds = min !== undefined || max !== undefined;
  const targets = new Set(query.target);
  const {rules, enabled} = commandSelection(query);
  if (!hasBounds && !targets.size && !rules.size) return undefined;
  const includesBoth = targets.has('game') || targets.has('editor');
  return e => (!targets.size || targets.has(e.target) || (e.target === 'both' && includesBoth)) &&
    (!rules.size || enabled(e.verb)) &&
    (!hasBounds || (hasDuration(e) && e.durationMs >= (min ?? 0) && e.durationMs <= (max ?? Infinity)));
}

function createQueries(root, options = {}) {
  // One working grouping per source. Recently superseded groupings stay addressable
  // while someone pages through them. No query results are persisted.
  const latest = new Map(), packets = new Map(), history = new Map();
  function group(stamp, events, source, groups, packet) {
    let bursts;
    if (packet) {
      bursts = prepareBursts(events, {source, groups}).bursts;
    } else {
      const ordinary = [], review = [];
      for (const event of events) (reviewActivity(event) ? review : ordinary).push(event);
      bursts = prepareBursts(ordinary, {source}).bursts;
      for (const burst of prepareBursts(review, {source}).bursts) bursts.push(Object.assign(burst, {reviewActivity:true}));
    }
    return {stamp, source, packet, version:randomUUID(), bursts, byId:new Map(bursts.map(b => [b.id, b]))};
  }

  function live(source, refresh) {
    const cutoff = cutoffDay();
    let stamp = sourceRevision(root, cutoff, source);
    const current = latest.get(source);
    if (!refresh && current && current.stamp === stamp) return current;
    let events = readReportEvents(root, {source, reindex:Boolean(refresh), retainCommands:false});
    // A cold read can create a bucket index directory. A concurrent capture can
    // change the same stamp. Read the new version once before publishing either.
    const after = sourceRevision(root, cutoff, source);
    if (after !== stamp) {
      stamp = after;
      events = readReportEvents(root, {source, retainCommands:false});
    }
    const snapshot = group(stamp, events, source);
    latest.set(source, snapshot);
    return snapshot;
  }

  function frozen(id, refresh) {
    const entry = archive.lookup(root, id);
    const current = packets.get(entry.id);
    if (!refresh && current && current.stamp === entry.stamp) return current;
    const p = archive.loadPacket(root, entry.source, entry.slot);
    const packet = {id:p.id, at:p.at, source:p.source, feature:p.feature, calls:p.events.length};
    const snapshot = group(entry.stamp, p.events, p.source, p.bursts, packet);
    keepRecent(packets, p.id, snapshot, 2);
    return snapshot;
  }

  function selection(query) {
    if (query.packet) return [frozen(query.packet, query.refresh)];
    const sources = archive.SOURCES.filter(source => query.includeReview || source !== 'review');
    return sources.map(s => live(s, query.refresh));
  }

  function matches(snapshots, query, range) {
    return snapshots.flatMap(s => s.bursts).filter(b => {
      const at = Date.parse(b.at);
      return (query.packet || query.includeReview || !b.reviewActivity) &&
        (!query.harness || b.header.harness === query.harness) &&
        (!query.outcome || b.outcomes[query.outcome] > 0) && (!range || time.matches(at, at + b.durationMs, range));
    }).sort(newestFirst);
  }

  function overview(query = {}) {
    const range = time.range(query.from, query.to);
    const bursts = matches(selection(query), query, range);
    const failures = bursts.filter(b => b.outcomes.error);
    const totals = bursts.reduce((n, b) => ({calls:n.calls + b.count, errors:n.errors + (b.outcomes.error || 0)}), {calls:0, errors:0});
    return {...totals, total:bursts.length, recent:bursts.slice(0, 8), range,
      errorBurst:failures.length === 1 ? failures[0].id : undefined};
  }

  function list(query = {}) {
    const {rows, offset} = pageOptions(query);
    const range = !query.packet && time.range(query.from, query.to);
    const snapshots = selection(query);
    const matching = matches(snapshots, query, range);
    return {bursts:matching.slice(offset, offset + rows), matched:matching.length, rows, offset, range, packet:snapshots[0]?.packet};
  }

  function sessions(query = {}) {
    const {rows, offset} = pageOptions(query);
    const range = time.range(query.from, query.to);
    const grouped = groupSessions(matches(selection(query), query, range));
    const page = attachTitles(grouped.slice(offset, offset + rows), options);
    return {sessions:page, matched:grouped.length, rows, offset, range};
  }

  async function session(query) {
    const {rows, offset} = pageOptions(query);
    // Date filters find chats; opening one shows its complete retained history.
    const grouped = groupSessions(matches(selection(query), {...query, outcome:undefined}, undefined));
    const selected = grouped.find(session => session.id === query.id);
    if (!selected) throw Object.assign(new Error('This session has no retained bursts in this selection.'), {statusCode:404});
    attachTitles([selected], options);
    const context = await sessionTimeline(selected, options);
    const groupedTimeline = groupTimeline(context.timeline);
    const startedAt = context.timeline.find(item => Number.isFinite(Date.parse(item.at)))?.at || selected.at;
    return {session:selected, ...context, startedAt, timeline:groupedTimeline.slice(offset, offset + rows),
      matched:groupedTimeline.length, rows, offset};
  }

  async function detail(query) {
    const {rows, offset} = pageOptions(query);
    const filter = callFilter(query);
    const pinned = !query.refresh && history.get(query.version);
    const samePacket = pinned && (pinned.packet ?
      query.packet === pinned.packet.id || query.packet === aliasFor(pinned.packet.id) : !query.packet);
    const sameReviewScope = samePacket && (query.packet || pinned.includeReview === Boolean(query.includeReview));
    const snapshots = sameReviewScope ? pinned.snapshots : selection(query);
    const visible = b => b && (query.includeReview || query.packet || !b.reviewActivity);
    let snapshot = snapshots.find(s => visible(s.byId.get(query.burst)));
    let id = query.burst;
    if (!snapshot) {
      const ids = snapshots.flatMap(s => s.bursts.filter(visible).map(b => b.id));
      id = resolveAlias(query.burst, ids, 'burst');
      snapshot = snapshots.find(s => visible(s.byId.get(id)));
    }
    const stored = snapshot.byId.get(id);
    keepRecent(history, snapshot.version, {packet:snapshot.packet, includeReview:Boolean(query.includeReview), snapshots}, 4);
    // Keep the shared grouping immutable. The renderer needs the full membership
    // for placing notes, but only this request's page holds argument values.
    const burst = Object.create(Object.getPrototypeOf(stored), Object.getOwnPropertyDescriptors(stored));
    Object.assign(burst, burstPage(stored, query.outcome, offset, rows, filter));
    burst.events = burst.events.map(e => ({...e}));
    if (query.context) await require('./trace-context').attachContext([burst], burst.events);
    const range = !query.packet && (query.from || query.to) && time.range(query.from, query.to);
    const neighbors = matches(snapshots, {...query, outcome:undefined}, range);
    let position = neighbors.findIndex(b => b.id === id);
    if (position === -1) {
      neighbors.push(stored);
      neighbors.sort(newestFirst);
      position = neighbors.indexOf(stored);
    }
    const parent = stored.threadId ? attachTitles(groupSessions([stored]), options)[0] : undefined;
    return {burst, session:parent && {id:sessionId(stored), title:parent.title}, matched:burst.eventPage.matched, offset, rows, version:snapshot.version, packet:snapshot.packet,
      previousBurst:neighbors[position + 1]?.id, nextBurst:neighbors[position - 1]?.id,
      versionExpired:Boolean(query.version && query.version !== snapshot.version)};
  }
  return {overview, list, detail, sessions, session};
}

module.exports = {createQueries, commandSelection};
