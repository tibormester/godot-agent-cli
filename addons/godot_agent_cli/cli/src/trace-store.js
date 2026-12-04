const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { currentSession } = require('./sessions');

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
  const intents = path.join(path.dirname(eventsDir), 'intents');
  if (fs.existsSync(intents)) {
    for (const name of fs.readdirSync(intents)) {
      if (!/^[0-9a-f]{64}\.json(?:\.[0-9a-f-]{36}\.tmp)?$/.test(name)) continue;
      const file = path.join(intents, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat && stat.mtime.toISOString().slice(0, 10) < cutoff) fs.rmSync(file, { force: true });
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

// Node receives arguments after the shell has expanded them. JSON quoting preserves spaces,
// empty strings, escapes and newlines in a single display line without implying a shell dialect.
function displayCommand(args) {
  const secret = /^--(?:password|passwd|secret|token|api[-_]?key|(?:access|refresh|auth)[-_]?token|client[-_]?secret)(=|$)/i;
  const words = ['gdli'];
  let maskNext = false;
  for (let value of args) {
    if (maskNext) {
      value = '[redacted]';
      maskNext = false;
    } else {
      const match = secret.exec(value);
      if (match?.[1] === '=') value = match[0] + '[redacted]';
      else if (match) maskNext = true;
    }
    words.push(/^[a-zA-Z0-9@%_+:,./=[\]-]+$/.test(value) ? value : JSON.stringify(value));
  }
  return words.join(' ');
}

// Only a known chat or an explicitly named playtest can carry intent across processes.
// The file stores a pointer. Its cited event already contains the purpose and expires normally.
function intentFile(root, event) {
  const session = currentSession();
  if (!event.threadId && session === 'default') return;
  const scope = JSON.stringify([event.source, event.threadId || '', session]);
  return path.join(traceDir(root), 'intents', createHash('sha256').update(scope).digest('hex') + '.json');
}

function inheritedIntent(root, file) {
  if (!file) return;
  try {
    const { day, event } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!DATE_DIR.test(day) || day < cutoffDay() || !EVENT_FILE.test(event)) return;
    const stored = JSON.parse(fs.readFileSync(path.join(traceDir(root), 'events', day, event), 'utf8'));
    if (typeof stored.intent === 'string') return stored.intent;
  } catch { /* A missing or expired run simply has no known intent. */ }
}

function setIntent(trace, intent, newRun) {
  if (!trace || (intent === undefined && !newRun)) return;
  trace.event.intent = intent || undefined;
  try {
    // Republish the start so the tag survives interruption even before Godot replies.
    publish(trace.file, trace.event);
    if (!trace.scope) return;
    if (!intent) {
      fs.rmSync(trace.scope, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(trace.scope), { recursive: true });
    const tmp = trace.scope + '.' + trace.event.id + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({day: trace.event.at.slice(0, 10), event: path.basename(trace.file)}), { mode: 0o600 });
    try { fs.renameSync(tmp, trace.scope); } finally { fs.rmSync(tmp, { force: true }); }
  } catch { /* The current call still keeps its explicit intent in memory. */ }
}

function start(root, verb, args) {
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
    if (args) event.command = displayCommand(args);
    let scope;
    try { scope = intentFile(root, event); } catch { /* Still record invalid session selections. */ }
    event.intent = inheritedIntent(root, scope);
    const file = path.join(day, id + '.json');
    const started = performance.now();
    publish(file, event);
    // Recheck old buckets once on the first capture of each UTC day.
    if (created) {
      try { pruneExpired(events); } catch { /* A busy old bucket must not lose this event's outcome. */ }
    }
    event.stage = 'parse';
    return { event, file, started, scope };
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

module.exports = { readEvents, setEnabled, status, start, setIntent, finish };
