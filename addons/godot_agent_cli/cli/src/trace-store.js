const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { currentSession, sameProject } = require('./sessions');
const { projectRevision, evolutionEnabled } = require('./trace-revision');
const { harnessIdentity, captureIdentity } = require('./trace-harness');
const {saveMetadata} = require('./trace-metadata');
const { capturesParameters } = require('./trace-privacy');
const { recordIssue } = require('./trace-diagnostics');
const {readIndexedEvents, pruneDay, DAY: DATE_DIR, EVENT: EVENT_FILE, HOUR, SOURCES} = require('./trace-index');

const RETENTION_DAYS = 30;

function traceDir(root) {
  return path.join(root, '.gdli', 'traces');
}

function status(root) {
  const configured = !fs.existsSync(path.join(traceDir(root), 'disabled')) &&
    (fs.existsSync(path.join(root, 'project.godot')) || fs.existsSync(path.join(traceDir(root), 'enabled')));
  const override = process.env.GDLI_TRACE;
  const enabled = override === '1' || (override !== '0' && configured);
  return { configured, enabled, captureParameters: capturesParameters(root), retentionDays: RETENTION_DAYS };
}

function setEnabled(root, enabled) {
  const dir = traceDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'disabled');
  if (enabled) {
    fs.rmSync(file, { force: true });
  }
  const marker = enabled ? path.join(dir, 'enabled') : file;
  try { fs.writeFileSync(marker, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return status(root);
}

function cutoffDay() {
  return new Date(Date.now() - (RETENTION_DAYS - 1) * 86400000).toISOString().slice(0, 10);
}

function pruneExpired(eventsDir) {
  const cutoff = cutoffDay();
  for (const entry of fs.readdirSync(eventsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !DATE_DIR.test(entry.name) || entry.name >= cutoff) continue;
    pruneDay(path.join(eventsDir, entry.name));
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

// A constant-size wake signal survives editor restarts. One rename makes the
// complete notification visible to a directory watcher on Windows and POSIX.
function signalActivity(trace, phase) {
  if (!trace.notifyEvolution) return;
  const file = path.join(trace.root, '.gdli', 'evolution', 'activity.json');
  const temp = file + '.' + trace.event.id + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(temp, JSON.stringify({id:trace.event.id, at:Date.now(), phase}), {mode:0o600});
    fs.renameSync(temp, file);
    const listener = path.join(trace.root, 'addons', 'gdli_evolution', 'listener.js');
    if (fs.existsSync(listener)) require(listener).start(trace.root, {automatic:true})
      .catch(error => recordIssue(trace.root, 'start-evolution-listener', error, listener));
  } catch (error) { recordIssue(trace.root, 'notify-evolution', error, file); }
  finally { try { fs.rmSync(temp, {force:true}); } catch {} }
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
  const caller = event.threadId || (event.harness !== 'human' && event.harness !== 'codex' ? event.harness : '');
  const scope = JSON.stringify([event.source, caller, session]);
  return path.join(traceDir(root), 'intents', createHash('sha256').update(scope).digest('hex') + '.json');
}

function inheritedIntent(root, file) {
  if (!file) return;
  try {
    const { day, event, source, hour } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!DATE_DIR.test(day) || day < cutoffDay() || !EVENT_FILE.test(event)) return;
    const dir = path.join(traceDir(root), 'events', day);
    if (source !== undefined && (!SOURCES.has(source) || !HOUR.test(hour))) return;
    const stored = JSON.parse(fs.readFileSync(source === undefined ? path.join(dir, event) : path.join(dir, source, hour, event), 'utf8'));
    if (typeof stored.intent === 'string') return stored.intent;
  } catch (error) {
    if (error.code !== 'ENOENT') recordIssue(root, 'read-intent', error, file);
  }
}

function setIntent(trace, intent, newRun) {
  if (!trace || (intent === undefined && !newRun)) return;
  if (!trace.captureParameters) intent = undefined;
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
    fs.writeFileSync(tmp, JSON.stringify({day: trace.event.at.slice(0, 10), source: trace.event.source,
      hour: trace.event.at.slice(11, 13), event: path.basename(trace.file)}), { mode: 0o600 });
    try { fs.renameSync(tmp, trace.scope); } finally { fs.rmSync(tmp, { force: true }); }
  } catch (error) { recordIssue(trace.root, 'write-intent', error, trace.file); }
}

function start(root, verb, args) {
  try {
    const settings = status(root);
    if (!settings.enabled) return null;
    const at = new Date().toISOString();
    const id = randomUUID();
    const events = path.join(traceDir(root), 'events');
    const day = path.join(events, at.slice(0, 10));
    const created = fs.mkdirSync(day, { recursive: true });
    let identity;
    try { identity = captureIdentity(); }
    catch (error) {
      recordIssue(root, 'read-harness-metadata', error);
      identity = harnessIdentity();
    }
    const { harness, gdliSession, threadId, toolCallId } = identity;
    const event = {
      id, at, durationMs: 0, cliVersion: require('../../package.json').version,
      harness, gdliSession, threadId, toolCallId,
      source: SOURCES.has(process.env.GDLI_TRACE_SOURCE) ? process.env.GDLI_TRACE_SOURCE : 'development',
      ...(process.env.GDLI_TRACE_REVIEW === '1' && {reviewActivity:true}),
      verb, target: 'auto', outcome: 'unknown', stage: 'start', code: null,
    };
    const evolution = evolutionEnabled(root);
    const checkoutRevision = projectRevision(root, evolution);
    const localRevision = checkoutRevision && sameProject(path.resolve(__dirname, '..'), path.join(root, 'addons/godot_agent_cli/cli'))
      ? checkoutRevision : undefined;
    if (localRevision) event.projectRevision = localRevision;
    if (settings.captureParameters && args) event.command = displayCommand(args);
    let scope;
    try { scope = intentFile(root, event); } catch { /* Still record invalid session selections. */ }
    if (settings.captureParameters) event.intent = inheritedIntent(root, scope);
    const bucket = path.join(day, event.source, at.slice(11, 13));
    fs.mkdirSync(bucket, {recursive: true});
    const file = path.join(bucket, id + '.json');
    try { event.metadataRef = saveMetadata(day, identity.agentMetadata); }
    catch (error) { recordIssue(root, 'write-harness-metadata', error, day); }
    const started = performance.now();
    publish(file, event);
    // Recheck old buckets once on the first capture of each UTC day.
    if (created) {
      try { pruneExpired(events); } catch (error) { recordIssue(root, 'expire-events', error); }
    }
    event.stage = 'parse';
    const trace = {event, file, started, scope, root, checkoutRevision, localRevision, captureParameters:settings.captureParameters,
      notifyEvolution:evolution && event.source === 'development' && !event.reviewActivity};
    signalActivity(trace, 'start');
    return trace;
  } catch (error) {
    recordIssue(root, 'start-recording', error, error.path || path.join(traceDir(root), 'events'));
    return null; // Observability must not interrupt gameplay or alter CLI output.
  }
}

function runtimeRevision(trace, reply) {
  if (!trace) return;
  delete trace.event.projectRevision;
  if (trace.checkoutRevision && reply?.projectRevision === trace.checkoutRevision && sameProject(trace.root, reply.project)) {
    trace.event.projectRevision = trace.checkoutRevision;
  }
}

function finish(trace, exitCode) {
  if (!trace) return;
  try {
    const event = trace.event;
    event.durationMs = Math.max(0, Math.round(performance.now() - trace.started));
    event.outcome = exitCode === 0 ? 'ok' : 'error';
    publish(trace.file, event);
    signalActivity(trace, 'finish');
  } catch (error) { recordIssue(trace.root, 'finish-recording', error, trace.file); }
}

function readReportEvents(root, options) {
  return readIndexedEvents(root, cutoffDay(), options);
}

function readEvents(root, options) {
  return readReportEvents(root, options).map(row => ({...row}));
}

module.exports = { cutoffDay, readEvents, readReportEvents, setEnabled, status, start, setIntent, finish, displayCommand, runtimeRevision };
