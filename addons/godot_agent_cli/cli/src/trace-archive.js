// Packet files are the authority. These disposable indexes can be rebuilt from
// them after a crash, a cache deletion, or an edit made outside the CLI.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { aliasFor, resolveAlias } = require('./trace-alias');

const SOURCES = ['development', 'test', 'review', 'experiment'];
const SLOT = /^\d{8}\.json$/;
const PACKET = /^E-[a-f0-9-]{36}$/;
const store = (root, ...parts) => path.join(root, '.gdli', 'traces', 'reviews', ...parts);

function names(dir) {
  try { return fs.readdirSync(dir).sort(); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
function directory(root, dir, operation) {
  try { return names(dir); }
  catch (error) { issue(root, operation, error, dir); return null; }
}

function publish(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    try { fs.linkSync(temp, file); return true; }
    catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  } finally { fs.rmSync(temp, { force: true }); }
}

function issue(root, action, error, file) {
  require('./trace-diagnostics').recordIssue(root, action, error, file);
}

function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function validateSource(source) {
  if (!SOURCES.includes(source)) throw new Error('Choose a single source: ' + SOURCES.join(', '));
  return source;
}

function packetFile(root, source, slot) { return store(root, 'packets', source, slot); }
function receiptFile(root, id) { return store(root, 'finished', id + '.json'); }
function cacheFile(root, source, name) {
  return path.join(root, '.gdli', 'traces', 'cache', 'reviews', source + '-' + name + '-v1.json');
}
function cacheRead(file) {
  try {
    const data = read(file);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* A missing or damaged index is rebuilt from evidence files. */ }
  return {};
}
function cacheWrite(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(temp, JSON.stringify(data), {flag: 'wx', mode: 0o600});
    fs.renameSync(temp, file);
  } catch { /* Immutable packets remain usable on read-only media. */ }
  finally { try { fs.rmSync(temp, {force: true}); } catch { /* disposable cache */ } }
}
function stamp(file) {
  const stat = fs.statSync(file, {bigint: true, throwIfNoEntry: false});
  return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/') : null;
}
function validTime(at) { return typeof at === 'string' && Number.isFinite(Date.parse(at)); }

function loadPacket(root, source, slot) {
  const file = packetFile(root, source, slot);
  try {
    const p = read(file);
    if (!p || typeof p.id !== 'string' || !PACKET.test(p.id) || p.source !== source || !validTime(p.at) ||
        (p.schema !== undefined && p.schema !== 1) ||
        !Array.isArray(p.events) || !p.events.length || !Array.isArray(p.bursts)) {
      throw new Error('Invalid packet header, source or event list');
    }
    const members = new Set();
    for (const e of p.events) {
      if (!e || typeof e.id !== 'string' || members.has(e.id) || e.source !== source ||
          typeof e.verb !== 'string' || typeof e.target !== 'string' || !validTime(e.at) ||
          !Number.isFinite(e.durationMs) || e.durationMs < 0 || !['ok', 'error', 'unknown'].includes(e.outcome)) {
        throw new Error('Invalid or duplicate event in evidence packet');
      }
      members.add(e.id);
    }
    const bursts = new Set();
    for (const b of p.bursts) {
      if (!b || typeof b.id !== 'string' || bursts.has(b.id) || !Array.isArray(b.eventIds) ||
          !b.eventIds.length || !b.eventIds.every(id => members.delete(id))) {
        throw new Error('Invalid burst membership in evidence packet');
      }
      bursts.add(b.id);
    }
    if (members.size) throw new Error('Evidence packet lacks burst membership');
    return p;
  } catch (err) {
    issue(root, 'read-packet', err, file);
    throw new Error('Cannot read evidence packet ' + file + ': ' + err.message);
  }
}

function readReceipt(root, id) {
  const file = receiptFile(root, id);
  try {
    const value = read(file);
    if (value?.packetId !== id || !validTime(value.at)) throw new Error('Invalid finish receipt');
    return value;
  } catch (err) {
    if (err.code !== 'ENOENT') issue(root, 'read-receipt', err, file);
    return null;
  }
}

function isFinished(root, packet) { return Boolean(readReceipt(root, packet.id)); }

function catalog(root, source) {
  validateSource(source);
  const file = cacheFile(root, source, 'catalog');
  const before = cacheRead(file);
  const files = directory(root, store(root, 'packets', source), 'read-packet');
  if (!files) return {entries: [], next: null};
  const slots = files.filter(name => SLOT.test(name));
  let receiptsAvailable = true;
  const receiptDir = store(root, 'finished');
  try {
    const stat = fs.statSync(receiptDir, {throwIfNoEntry: false});
    if (stat && !stat.isDirectory()) throw Object.assign(new Error('Invalid receipt directory'), {code: 'ENOTDIR'});
  } catch (error) {
    issue(root, 'read-receipt', error, receiptDir);
    receiptsAvailable = false;
  }
  const entries = {};
  let dirty = Object.keys(before).length !== slots.length;
  for (const slot of slots) {
    const payloadFile = packetFile(root, source, slot);
    try {
      const version = stamp(payloadFile);
      let entry = before[slot];
      if (!version) { dirty = true; continue; }
      if (entry?.stamp !== version || (!entry.invalid && (entry.metadataVersion!==1 || typeof entry.id !== 'string' || !PACKET.test(entry.id) ||
          !Number.isSafeInteger(entry.calls) || !Number.isFinite(entry.first) ||
          !Number.isFinite(entry.last) || !validTime(entry.at)))) {
        dirty = true;
        try {
          const p = loadPacket(root, source, slot);
          let first = Infinity, last = -Infinity;
          for (const e of p.events) {
            const time = Date.parse(e.at);
            first = Math.min(first, time);
            last = Math.max(last, time);
          }
          entry = {stamp: version, id: p.id, at: p.at, calls: p.events.length, first, last,metadataVersion:1,
            ...(typeof p.evolutionJob==='string' && {evolutionJob:p.evolutionJob}),...(p.execution && {execution:p.execution})};
        } catch { entry = {stamp: version, invalid: true}; }
      }
      if (!entry.invalid) {
        const file = receiptFile(root, entry.id);
        let receipt = null;
        try { if (receiptsAvailable) receipt = stamp(file); }
        catch (error) { issue(root, 'read-receipt', error, file); }
        if (entry.receipt !== receipt || typeof entry.finished !== 'boolean') {
          entry = {...entry, receipt, finished: Boolean(receipt && readReceipt(root, entry.id))};
          dirty = true;
        }
      }
      entries[slot] = entry;
    } catch (error) { dirty = true; issue(root, 'read-packet', error, payloadFile); }
  }
  if (dirty) cacheWrite(file, entries);
  return {
    next: slots.length ? Number(slots.at(-1).slice(0, 8)) + 1 : 1,
    entries: Object.entries(entries).filter(([, entry]) => !entry.invalid)
      .map(([slot, entry]) => ({...entry, slot, source}))
  };
}

function allEntries(root) {
  return SOURCES.flatMap(source => catalog(root, source).entries);
}
function lookup(root, id) {
  const entries = allEntries(root);
  const canonical = resolveAlias(id, entries.map(p => p.id), 'evidence packet');
  const matches = entries.filter(p => p.id === canonical);
  if (matches.length !== 1) throw new Error('Duplicate evidence packet ID: ' + canonical);
  return matches[0];
}
function packetById(root, id) {
  const entry = lookup(root, id);
  return loadPacket(root, entry.source, entry.slot);
}
function packetPage(root, {limit = 10, offset = 0} = {}) {
  const sorted = allEntries(root).sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
  const items = sorted.slice(offset, offset + limit).map(({id, source, at, calls, finished}) =>
    ({id, alias: aliasFor(id), source, at, calls, finished}));
  return {items, matched: sorted.length};
}
function packetSummaries(root, options) {
  return packetPage(root, options).items;
}
function finish(root, id) {
  const entry = lookup(root, id);
  const file = receiptFile(root, entry.id);
  const value = {packetId: entry.id, at: new Date().toISOString()};
  if (publish(file, value)) return value;
  const receipt = readReceipt(root, entry.id);
  if (!receipt) throw new Error('Repair or move the invalid finish receipt before finishing: ' + file);
  return receipt;
}

// Only packets overlapping the current input can contain its event IDs. Keep
// just their ID/outcome pairs for this window, separately from the list index.
function priorOutcomes(root, source, entries, events) {
  const previous = new Map();
  if (!events.length) return previous;
  let first = Infinity, last = -Infinity;
  for (const e of events) {
    const time = Date.parse(e.at);
    first = Math.min(first, time);
    last = Math.max(last, time);
  }
  const file = cacheFile(root, source, 'coverage');
  const before = cacheRead(file);
  const current = {};
  let dirty = false;
  for (const p of entries) {
    if (p.last < first || p.first > last) continue;
    let covered = before[p.slot];
    if (covered?.stamp !== p.stamp || !Array.isArray(covered.pairs) || covered.pairs.length !== p.calls ||
        !covered.pairs.every(pair => Array.isArray(pair) && typeof pair[0] === 'string' && ['ok', 'error', 'unknown'].includes(pair[1]))) {
      dirty = true;
      try {
        const packet = loadPacket(root, source, p.slot);
        covered = {stamp: p.stamp, pairs: packet.events.map(e => [e.id, e.outcome])};
      } catch { continue; }
    }
    current[p.slot] = covered;
    for (const [id, outcome] of covered.pairs) previous.set(id, outcome);
  }
  if (dirty || Object.keys(current).length !== Object.keys(before).length) cacheWrite(file, current);
  return previous;
}

module.exports = { SOURCES, SLOT, PACKET, store, read, directory, publish, issue, validateSource, validTime,
  cacheFile, cacheRead, cacheWrite, stamp,
  lookup, allEntries, catalog, priorOutcomes, loadPacket, packetFile, packetById, packetPage, packetSummaries, finish, isFinished };
