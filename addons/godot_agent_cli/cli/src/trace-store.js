const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const RETENTION_DAYS = 30;
const DATE_DIR = /^\d{4}-\d\d-\d\d$/;
const EVENT_FILE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;
const SOURCES = new Set(['development', 'test', 'review', 'experiment']);

function traceDir(root) {
  return path.join(root, '.gdli', 'traces');
}

function status(root) {
  const configured = fs.existsSync(path.join(traceDir(root), 'enabled'));
  const override = process.env.GDLI_TRACE;
  const enabled = override === '1' || (override !== '0' && configured);
  return { configured, enabled, retentionDays: RETENTION_DAYS };
}

function setEnabled(root, enabled) {
  const dir = traceDir(root);
  const file = path.join(dir, 'enabled');
  if (enabled) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, '');
  } else {
    fs.rmSync(file, { force: true });
  }
  return status(root);
}

function cutoffDay() {
  return new Date(Date.now() - (RETENTION_DAYS - 1) * 86400000).toISOString().slice(0, 10);
}

function pruneExpired(eventsDir) {
  const cutoff = cutoffDay();
  for (const entry of fs.readdirSync(eventsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !DATE_DIR.test(entry.name) || entry.name >= cutoff) continue;
    const dir = path.join(eventsDir, entry.name);
    for (const name of fs.readdirSync(dir)) {
      if (EVENT_FILE.test(name.replace(/\.tmp$/, ''))) fs.rmSync(path.join(dir, name), { force: true });
    }
    try { fs.rmdirSync(dir); } catch (error) {
      if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error;
    }
  }
}

function publish(file, event) {
  // Unique path per invocation. Concurrent processes never share an append or an update.
  fs.writeFileSync(file + '.tmp', JSON.stringify(event) + '\n', { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function safeId(value) {
  return /^[A-Za-z0-9_.:-]{1,160}$/.test(value || '') ? value : undefined;
}

function start(root, verb) {
  try {
    if (!status(root).enabled) return null;
    const at = new Date().toISOString();
    const id = randomUUID();
    const events = path.join(traceDir(root), 'events');
    const day = path.join(events, at.slice(0, 10));
    const created = fs.mkdirSync(day, { recursive: true });
    const event = {
      id, at, durationMs: 0, cliVersion: require('../../package.json').version,
      threadId: safeId(process.env.CODEX_THREAD_ID),
      toolCallId: safeId(process.env.CODEX_TOOL_CALL_ID),
      source: SOURCES.has(process.env.GDLI_TRACE_SOURCE) ? process.env.GDLI_TRACE_SOURCE : 'development',
      verb, target: 'auto', outcome: 'unknown', stage: 'start', code: null,
    };
    const file = path.join(day, id + '.json');
    const started = performance.now();
    publish(file, event);
    // Recheck old buckets once on the first capture of each UTC day.
    if (created) {
      try { pruneExpired(events); } catch { /* A busy old bucket must not lose this event's outcome. */ }
    }
    event.stage = 'parse';
    return { event, file, started };
  } catch {
    return null; // Observability must not interrupt gameplay or alter CLI output.
  }
}

function finish(trace, exitCode) {
  if (!trace) return;
  try {
    const event = trace.event;
    event.durationMs = Math.max(0, Math.round(performance.now() - trace.started));
    event.outcome = exitCode === 0 ? 'ok' : 'error';
    publish(trace.file, event);
  } catch { /* A previously published start remains available as an unknown outcome. */ }
}

function readEvents(root) {
  const events = path.join(traceDir(root), 'events');
  let days;
  try { days = fs.readdirSync(events, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const cutoff = cutoffDay();
  const rows = [];
  for (const day of days) {
    if (!day.isDirectory() || !DATE_DIR.test(day.name) || day.name < cutoff) continue;
    const dir = path.join(events, day.name);
    for (const name of fs.readdirSync(dir)) {
      if (!EVENT_FILE.test(name)) continue;
      try { rows.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

module.exports = { readEvents, setEnabled, status, start, finish };
