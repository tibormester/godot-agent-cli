// Raw event JSON is authoritative. Per-hour indexes contain summary fields only;
// command arguments are opened when a displayed row (or frozen packet) needs them.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {loadMetadata} = require('./trace-metadata');

const DAY = /^\d{4}-\d\d-\d\d$/;
const HOUR = /^(?:[01]\d|2[0-3])$/;
const EVENT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;
const SOURCES = new Set(['development', 'test', 'experiment', 'review']);
const INDEX = 'summary-v1.json';
const fields = ['id', 'at', 'durationMs', 'harness', 'gdliSession', 'playtestBoundary', 'threadId',
  'toolCallId', 'metadataRef', 'source', 'reviewActivity', 'verb', 'verbOrigin', 'cliVersion', 'projectRevision', 'target', 'outcome', 'stage', 'code', 'connectRetries', 'evalMode', 'intent'];
const metric = (metrics, key) => { if (metrics) metrics[key] = (metrics[key] || 0) + 1; };

function note(root, operation, error, file) {
  if (error.code !== 'ENOENT') require('./trace-diagnostics').recordIssue(root, operation, error, file);
}

function entries(root, dir, metrics) {
  try { return fs.readdirSync(dir, {withFileTypes: true}); }
  catch (error) {
    if (error.code !== 'ENOENT') metric(metrics, 'readErrors');
    note(root, 'read-events', error, dir);
    return [];
  }
}

function revision(file) {
  const s = fs.statSync(file, {bigint: true, throwIfNoEntry: false});
  return s && [s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}

function valid(row, name, source) {
  return row && row.id + '.json' === name && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) &&
    Number.isFinite(row.durationMs) && row.durationMs >= 0 && typeof row.verb === 'string' &&
    typeof row.target === 'string' && ['ok', 'error', 'unknown'].includes(row.outcome) &&
    SOURCES.has(row.source) && (!source || row.source === source);
}

function readRaw(root, dir, name, source, metrics) {
  const file = path.join(dir, name);
  try {
    metric(metrics, 'eventFilesRead');
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!valid(row, name, source)) throw Object.assign(new Error('Invalid event'), {code: 'INVALID_EVENT'});
    return row;
  } catch (error) {
    metric(metrics, 'eventsSkipped');
    note(root, 'read-event', error, file);
  }
}

function readCache(dir, source) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, '.index', INDEX), 'utf8'));
    if (saved.schema === 2 && typeof saved.stamp === 'string' && Array.isArray(saved.entries) && saved.entries.every(e =>
      typeof e?.name === 'string' && EVENT.test(e.name) && typeof e.rev === 'string' &&
      typeof e.command === 'boolean' && valid(e.row, e.name, source))) return saved;
  } catch { /* Missing or damaged caches can be rebuilt from the events. */ }
}

function writeCache(dir, stamp, items) {
  const dest = path.join(dir, '.index', INDEX);
  const tmp = dest + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({schema:2, stamp, entries: items}), {mode: 0o600});
    fs.renameSync(tmp, dest);
  } catch { /* Read-only or busy projects still have a complete report. */ }
  finally { try { fs.rmSync(tmp, {force: true}); } catch {} }
}

function readBucket(root, dir, source, names, metrics, reindex) {
  metric(metrics, 'bucketsRead');
  const saved = reindex ? undefined : readCache(dir, source);
  let cacheable = true;
  try { if (!saved) fs.mkdirSync(path.join(dir, '.index'), {recursive: true}); }
  catch { cacheable = false; }
  let stamp;
  try { stamp = revision(dir); } catch (error) { note(root, 'read-events', error, dir); }
  // New writers always replace events by rename, which changes the directory.
  // Legacy directories can also contain hand-edited files: check their revisions.
  if (saved && source && stamp && saved.stamp === stamp) {
    metric(metrics, 'indexHits');
    return saved.entries;
  }
  const prior = new Map(saved?.entries.map(e => [e.name, e]));
  const items = [];
  let changed = !saved || stamp !== saved.stamp;
  let complete = true;
  for (const name of names || entries(root, dir, metrics).filter(e => e.isFile() && EVENT.test(e.name)).map(e => e.name)) {
    try {
      const rev = revision(path.join(dir, name));
      if (!rev) continue;
      const previous = prior.get(name);
      if (previous?.rev === rev) { items.push(previous); continue; }
      changed = true;
      const row = readRaw(root, dir, name, source, metrics);
      if (!row) { complete = false; continue; }
      const summary = {};
      for (const key of fields) if (Object.hasOwn(row, key)) summary[key] = row[key];
      items.push({name, rev, command: typeof row.command === 'string', row: summary});
    } catch (error) {
      complete = false;
      metric(metrics, 'readErrors');
      note(root, 'read-event', error, path.join(dir, name));
    }
  }
  // Never publish a mixed snapshot under the revision of a later write.
  if (cacheable && stamp && (changed || items.length !== prior.size)) {
    // Keep reusable good entries after an error, and retry damaged files on the
    // next query even if the operator repaired one in place.
    try { if (revision(dir) === stamp) writeCache(dir, complete ? stamp : '', items); } catch {}
  }
  return items;
}

function visitBuckets(root, cutoff, source, visit, metrics) {
  const base = path.join(root, '.gdli', 'traces', 'events');
  for (const day of entries(root, base, metrics)) {
    if (!day.isDirectory() || !DAY.test(day.name) || day.name < cutoff) continue;
    const d = path.join(base, day.name);
    const children = entries(root, d, metrics);
    const legacy = children.filter(e => e.isFile() && EVENT.test(e.name)).map(e => e.name);
    if (legacy.length) visit(d, d, undefined, legacy);
    for (const s of children) {
      if (!s.isDirectory() || !SOURCES.has(s.name) || (source !== 'all' && s.name !== source)) continue;
      const parent = path.join(d, s.name);
      for (const h of entries(root, parent, metrics)) {
        if (h.isDirectory() && HOUR.test(h.name)) visit(d, path.join(parent, h.name), s.name);
      }
    }
  }
}

// The recorder publishes by rename. Hour-directory stamps therefore track ordinary
// additions, completions and removals without statting every current event.
function sourceRevision(root, cutoff, source) {
  const stamps = [cutoff];
  const days = new Set();
  function mark(file) {
    try { stamps.push([file, revision(file)]); }
    catch (error) { note(root, 'read-events', error, file); stamps.push([file, error.code]); }
  }
  visitBuckets(root, cutoff, source, (day, dir, bucketSource, legacy) => {
    days.add(day);
    if (bucketSource) mark(dir);
    else for (const name of legacy) mark(path.join(dir, name));
  });
  for (const day of days) mark(path.join(day, 'metadata'));
  return JSON.stringify(stamps.sort());
}

function readIndexedEvents(root, cutoff, {source = 'all', thread, metrics, reindex = false, retainCommands = true} = {}) {
  if (source !== 'all' && !SOURCES.has(source)) throw new Error('Unknown trace source: ' + source);
  const rows = [];
  const metadata = new Map();
  function collect(day, dir, bucketSource, names) {
    for (const item of readBucket(root, dir, bucketSource, names, metrics, reindex)) {
      const row = item.row;
      if ((source !== 'all' && row.source !== source) || (thread && row.threadId !== thread)) continue;
      if (row.metadataRef !== undefined) {
        const ref = row.metadataRef;
        delete row.metadataRef;
        if (typeof ref === 'string' && /^[a-f0-9]{64}$/.test(ref)) {
          const key = day + '/' + ref;
          if (!metadata.has(key)) {
            let value;
            try { value = loadMetadata(day, ref); }
            catch (error) { metric(metrics, 'readErrors'); note(root, 'read-harness-metadata', error, day); }
            metadata.set(key, value);
          }
          Object.defineProperty(row, 'agentMetadata', {value: metadata.get(key)});
        }
      }
      if (item.command) Object.defineProperty(row, 'command', {enumerable: true, configurable: true, get() {
        const command = readRaw(root, dir, item.name, bucketSource, metrics)?.command;
        if (retainCommands) Object.defineProperty(row, 'command', {value: command, enumerable: true});
        return command;
      }});
      rows.push(row);
    }
  }
  visitBuckets(root, cutoff, source, collect, metrics);
  if (metrics) metrics.metadataRows = rows.length;
  return rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
}

// Remove only recognized data and cache files. Preserve unrelated files even in
// expired buckets. Do not follow directory links during cleanup.
function pruneDay(dir, level = 'day') {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const file = path.join(dir, entry.name);
    if (entry.isFile() && EVENT.test(entry.name.replace(/\.tmp$/, ''))) fs.rmSync(file, {force: true});
    else if (entry.isDirectory() && level === 'day' && SOURCES.has(entry.name)) pruneDay(file, 'source');
    else if (entry.isDirectory() && level === 'source' && HOUR.test(entry.name)) pruneDay(file, 'hour');
    else if (entry.isDirectory() && level === 'day' && entry.name === 'metadata') {
      for (const item of fs.readdirSync(file, {withFileTypes: true})) {
        if (item.isFile() && /^[a-f0-9]{64}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(item.name)) fs.rmSync(path.join(file, item.name), {force: true});
      }
      removeEmpty(file);
    }
    else if (entry.isDirectory() && entry.name === '.index') {
      for (const name of fs.readdirSync(file)) {
        if (name === INDEX || /^summary-v1\.json\.[0-9a-f-]{36}\.tmp$/.test(name)) fs.rmSync(path.join(file, name), {force: true});
      }
      removeEmpty(file);
    }
  }
  removeEmpty(dir);
}

function removeEmpty(dir) {
  try { fs.rmdirSync(dir); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
}

module.exports = {sourceRevision, readIndexedEvents, pruneDay, DAY, EVENT, HOUR, SOURCES};
