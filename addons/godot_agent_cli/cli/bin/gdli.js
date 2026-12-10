#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { currentSession, sessionDir } = require('../src/sessions');
const { killTracked } = require('../src/processes');
const { send, projectRoot, resolvePorts, getConnectRetryCount } = require('../src/client');
const { fetchRegistry, matchVerb, findInstance, targetMode, clientErr } = require('../src/router');
const launch = require('../src/launch');
const install = require('../src/install');
const fmt = require('../src/format');
const builtinVerbs = require('../docs/builtin-verbs.json');
const timing = require('../src/timing');
const traceStore = require('../src/trace-store');
const { capturesParameters } = require('../src/trace-privacy');
const diagnostics = require('../src/trace-diagnostics');

const { META_VERBS } = fmt;

if (process.argv[2]?.startsWith('--gdli-trace-call=')) {
  require('../src/trace-shell-binding').consume(process.argv, process.env);
}
const RAW_ARGS = process.argv.slice(2);
const GLOBAL_VALUES = new Set(['--port', '--scene', '--godot', '--timeout', '--timewarning', '--intent']);
// These server switches accept another flag immediately after them. --diff optionally
// consumes a mark name, but a token beginning with "--" cannot be a mark here.
const SERVER_SWITCHES = new Set(['--diff', '--ui', '--nodes', '--full', '--list', '--main',
  '--hold', '--release', '--clear', '--submit']);
// Verb names are a low-cardinality grouping key. Unrecognized input stays in the command display.
const KNOWN_HEADS = new Set([...META_VERBS, 'eval', 'inspect', 'click', 'drag', 'screenshot', 'wait']);
const commandIndex = (() => {
  for (let i = 0; i < RAW_ARGS.length; i++) {
    if (GLOBAL_VALUES.has(RAW_ARGS[i])) i++;
    else if (!RAW_ARGS[i].startsWith('-')) return i;
  }
  return -1;
})();
const tracesCommand = RAW_ARGS[commandIndex] === 'traces' ||
  (RAW_ARGS[commandIndex] === 'help' && RAW_ARGS[commandIndex + 1] === 'traces');
const benchmarkCommand = RAW_ARGS[commandIndex] === 'benchmark' ||
  (RAW_ARGS[commandIndex] === 'help' && RAW_ARGS[commandIndex + 1] === 'benchmark');
let trace;

function note(stage, target) {
  if (!trace) return;
  trace.event.stage = stage;
  if (target) trace.event.target = target;
  if (stage === 'connect' || stage === 'launch') traceStore.runtimeRevision(trace);
  if (stage === 'local' && trace.localRevision) trace.event.projectRevision = trace.localRevision;
}

function tracedOptions(opts, target, rest) {
  const options = timing.sendOptions(opts, target, rest);
  if (trace?.checkoutRevision) {
    options.onTrace = metadata => traceStore.runtimeRevision(trace, metadata);
  }
  return options;
}

function noteVerb(name, rest) {
  if (!trace) return;
  trace.event.verb = /^[\w-]+(?: [\w-]+)*$/.test(name) && name.length <= 160 ? name : 'unknown';
  if (META_VERBS.has(name)) trace.event.verbOrigin = 'builtin';
  if (name === 'eval') {
    if (rest.includes('--list')) trace.event.evalMode = 'list';
    else if (rest.includes('--save')) trace.event.evalMode = 'save';
    else if (rest.includes('--file')) trace.event.evalMode = 'file';
    else trace.event.evalMode = rest[0]?.startsWith('@') ? 'handle' : 'inline';
  }
}

function finishTrace(exitCode) {
  const retries = getConnectRetryCount();
  if (trace && retries) trace.event.connectRetries = retries;
  traceStore.finish(trace, exitCode);
}

function gdliLogPath() {
  return path.join(sessionDir(projectRoot()), 'failures.log');
}
function sessionPendingPath() {
  return path.join(sessionDir(projectRoot()), 'session.pending');
}

// A new session's marker is written lazily: launch stashes it as "pending", and it's flushed to the log
// only if/when that session produces a failure — so clean (failure-free) runs leave no marker behind.
function logSession(mode) {
  try {
    const file = sessionPendingPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `\n# ── session: ${mode} @ ${new Date().toISOString()} ──\n`);
  } catch (e) {}
}
function flushPendingSession(logFile) {
  const p = sessionPendingPath();
  const claimed = p + '.' + randomUUID();
  try { fs.renameSync(p, claimed); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const marker = fs.readFileSync(claimed, 'utf8');
    if (marker) fs.appendFileSync(logFile, marker, { mode: 0o600 });
  } finally { fs.rmSync(claimed, { force: true }); }
}

// Append a failed command to the per-project failure log (best-effort; never throws). A testing aid:
// review .gdli/failures.log to see what went wrong this session. The session marker (if any) is flushed
// just before the first failure of that session.
function recordFailure(traceCode) {
  if (tracesCommand || benchmarkCommand) return;
  if (trace) trace.event.code = /^[a-zA-Z][a-zA-Z_0-9]{0,47}$/.test(traceCode) ? traceCode : 'other_error';
  try {
    const file = gdliLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    flushPendingSession(file);
    const root = projectRoot();
    const head = RAW_ARGS[commandIndex];
    const verb = trace?.event.verb || (KNOWN_HEADS.has(head) ? head : 'unknown');
    const cmd = capturesParameters(root) ? traceStore.displayCommand(RAW_ARGS) : 'gdli ' + verb;
    // Runtime error text can echo arbitrary parameters, source code or credentials.
    const category = /^[a-zA-Z][a-zA-Z_0-9]{0,47}$/.test(traceCode) ? traceCode : 'other_error';
    fs.appendFileSync(file, `${new Date().toISOString()}\t${cmd}\t${category}\n`, { mode: 0o600 });
  } catch (error) {
    if (traceStore.status(projectRoot()).enabled) diagnostics.recordIssue(projectRoot(), 'write-failure-log', error);
  }
}

// Print an error to the user AND record it to the failure log.
function emitErr(code, message, opts) {
  recordFailure(code);
  fmt.printErr(code, message, opts.json);
}

function targetForPort(port) {
  const ps = resolvePorts(process.cwd());
  if (port === ps.game) return 'game';
  if (port === ps.editor) return 'editor';
  return 'auto';
}

function parseGlobals(argv) {
  const opts = { json: false, data: false, game: false, editor: false, all: false, port: null, godot: null, scene: null, inEditor: false, headless: false, timeoutMs: null, warningMs: null };
  const rest = [];
  let afterServerFlag = false;
  let parseIntent = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') parseIntent = false;
    // A project-defined option can take any string, even the literal "--intent".
    // --intent=text or prefixing the verb makes the operator's annotation unambiguous.
    if (parseIntent && (a.startsWith('--intent=') || (a === '--intent' && !afterServerFlag))) {
      const value = a === '--intent' ? argv[++i] : a.slice('--intent='.length);
      if (value === undefined || (a === '--intent' && value.startsWith('--'))) {
        throw clientErr('--intent expects a short description (use --intent= to clear)');
      }
      opts.intent = value.replace(/\s+/g, ' ').trim();
      if (opts.intent.length > 240) throw clientErr('--intent accepts up to 240 characters');
      afterServerFlag = false;
      continue;
    }
    if (a === '--foreground' && (i < commandIndex || argv[commandIndex] === 'launch')) {
      opts.foreground = true;
      afterServerFlag = false;
      continue;
    }
    afterServerFlag = false;
    switch (a) {
      case '--json': opts.json = true; break;
      case '--data': opts.data = true; break;
      case '--game': opts.game = true; break;
      case '--editor': opts.editor = true; break;
      case '--all':
      case '--both': opts.all = true; break;
      case '--port': {
        const value = argv[++i];
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
          throw clientErr('--port expects an integer from 1 to 65535');
        }
        opts.port = Number(value);
        break;
      }
      case '--in-editor': opts.inEditor = true; break;
      case '--godot': opts.godot = argv[++i]; break;
      case '--scene': opts.scene = argv[++i]; break;
      case '--headless': opts.headless = true; break;
      case '--timeout': opts.timeoutMs = timing.parseDurationMs(argv[++i], '--timeout'); break;
      case '--timewarning': opts.warningMs = timing.parseDurationMs(argv[++i], '--timewarning'); break;
      case '--help': case '-h': rest.unshift('help'); break;
      default:
        rest.push(a);
        afterServerFlag = a.startsWith('--') && !a.includes('=') && !SERVER_SWITCHES.has(a);
    }
  }
  return { opts, rest };
}

// --- Auto-launch: if a verb needs a live instance and none is up, spawn one (default behavior).
// Mode follows the verb's target — editor-only built-ins get an editor, everything else a game.
function autoLaunchMode(rest) {
  const editorVerb = rest[0] === 'file' || (rest[0] === 'scene' && rest[1] === 'save');
  return editorVerb ? 'editor' : 'game';
}

function defaultsToHeadless(rest, opts) {
  return rest[0] === 'eval' &&
    !opts.game &&
    !opts.editor &&
    !opts.inEditor &&
    !opts.foreground &&
    opts.port == null;
}

async function autoLaunch(mode, opts, headless) {
  // A one-shot process is private. Another shell can neither borrow it nor stop it mid-command.
  const session = headless ? `auto-${randomUUID()}` : currentSession();
  const r = await launch.launch({ ...opts, editor: mode === 'editor', game: mode === 'game',
    headless, session, transient: headless });
  if (r.ok === false || !r.port) {
    throw clientErr(`auto-launch (${mode}${headless ? ', headless' : ''}) failed: ${r.line}`);
  }
  if (r.launched) logSession(headless ? `${mode} (headless)` : mode);
  return r;
}

async function stopTransient(instance) {
  const { mode, pid, session, launch_id } = instance;
  const root = projectRoot();
  const stopped = await killTracked(root, mode, pid, session, launch_id);
  if (!stopped) return;
  const dir = sessionDir(root, session);
  fs.rmSync(path.join(dir, `launch-${mode}.log`), { force: true });
  // Remove only empty directories. Preserve any files written by project code.
  for (const empty of [path.join(dir, `${mode}.locks`), dir]) {
    try { fs.rmdirSync(empty); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    }
  }
}

// Keep the verified endpoint for the lifetime of the action, even if another launch
// changes the shared port file. Only stop private instances started by this command.
async function withInstance(rest, opts, action, target) {
  note('connect', targetMode(opts, target));
  const existing = await findInstance(opts, target);
  if (existing) {
    if (opts.headless && opts.port == null && !opts.json) process.stderr.write(`(using running ${existing.mode})\n`);
    return action(existing);
  }
  const mode = targetMode(opts, target) || autoLaunchMode(rest);
  const headless = opts.headless || defaultsToHeadless(rest, opts);
  note('launch', mode);
  const instance = await autoLaunch(mode, opts, headless);
  try {
    if (!opts.json) process.stderr.write(headless
      ? `(spawned a headless ${instance.mode} for this command; stopping it after)\n`
      : `(using ${instance.mode}; run 'gdli kill' to stop it)\n`);
    return await action(instance);
  } finally {
    if (headless && instance.launched) await stopTransient(instance);
  }
}

async function discoveryRegistry(opts, offlineOnly) {
  const instance = offlineOnly ? null : await findInstance(opts);
  if (!instance) {
    note('local', 'local');
    return { registry: builtinVerbs, offline: true };
  }
  note('connect', instance.mode);
  const registry = await fetchRegistry(instance.port, tracedOptions(opts, instance.mode));
  note('lookup', instance.mode);
  return { registry, offline: false };
}

async function handleHelp(rest, opts) {
  const verbName = rest.filter(arg => arg !== '--offline').join(' ');
  if (META_VERBS.has(verbName)) {
    const [description, usage] = fmt.CLI_DETAILS[verbName];
    const command = ['gdli', verbName, usage].filter(Boolean).join(' ');
    note('local', 'local');
    fmt.printLine(description + '\n\n  ' + command, opts.json, {
      name: verbName, target: 'local', help: description, usage: command,
    });
    return 0;
  }
  const { registry, offline } = await discoveryRegistry(opts, rest.includes('--offline'));
  if (verbName) {
    const verb = registry.find(command => command.name === verbName);
    if (verb) {
      fmt.printLine(fmt.renderVerbHelp(verb) + '\n\n' + fmt.UNIVERSAL_FLAGS, opts.json, verb);
      return 0;
    }
    const group = registry.filter(command => command.module === verbName || command.name.startsWith(verbName + ' '));
    if (group.length) {
      fmt.printLine(fmt.renderRegistry(group), opts.json, group);
      return 0;
    }
    const fallback = offline ? ' Launch the game or editor to discover project verbs.' : '';
    emitErr('not_found', `Unknown verb: ${verbName}. Run gdli verbs for available commands.${fallback}`, opts);
    return 1;
  }
  const line = offline ? fmt.STATIC_USAGE + '\n\n' + fmt.renderRegistry(registry)
    : fmt.renderRegistry(registry) + '\n\n' + fmt.UNIVERSAL_FLAGS;
  fmt.printLine(line, opts.json, registry);
  return 0;
}

async function handleVerbs(rest, opts) {
  const offlineOnly = rest.includes('--offline');
  if (opts.headless && !offlineOnly) {
    const registry = await withInstance(['verbs'], opts, (instance) => {
      note('lookup', instance.mode);
      return fetchRegistry(instance.port, tracedOptions(opts, instance.mode));
    });
    fmt.printLine(fmt.renderRegistry(registry), opts.json, registry);
    return 0;
  }
  const { registry, offline } = await discoveryRegistry(opts, offlineOnly);
  const intro = offline ? 'Built-in verbs. Connect to a running game or editor to list project verbs.\n\n' : '';
  fmt.printLine(intro + fmt.renderRegistry(registry), opts.json, registry);
  return 0;
}

function extractFlagValue(tokens, flag) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === flag) return tokens[i + 1] || '';
  }
  return '';
}

function saveScreenshot(tokens, res, opts) {
  // --path is a plain synonym for --out, kept for agents that guess that name.
  const out = extractFlagValue(tokens, '--out') || extractFlagValue(tokens, '--path');
  const { format, width, height, b64 } = res.data;
  const dest = out || path.resolve(process.cwd(), `gdli-screenshot.${format}`);
  fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
  fmt.printOk({ path: dest, width, height }, opts.json, res, opts.data);
  return 0;
}

// Hybrid compile check: use a running instance if one's up (fast `check` server verb), else spawn a
// headless Godot to re-parse the project. Either way: print 'ok', or the failing files (+ messages).
async function handleCheck(opts) {
  note('connect', targetMode(opts));
  const instance = await findInstance(opts);

  let failures = [];
  let diagnostics = [];
  let errLines = [];
  let warning = null;
  if (instance) {
    const target = instance.mode || targetForPort(instance.port);
    note('check', target);
    const res = await send(instance.port, 'check', {}, undefined, tracedOptions(opts, target));
    if (!res.ok) { emitErr(res.err.code, res.err.message, opts); return 1; }
    failures = res.data && res.data.failures;
    if (!launch.isFailureList(failures)) {
      emitErr('check_error', 'checker returned an invalid list of failing scripts', opts);
      return 1;
    }
    diagnostics = res.data.diagnostics ?? [];
    if (!launch.isDiagnosticList(diagnostics)) {
      emitErr('check_error', 'checker returned invalid script diagnostics', opts);
      return 1;
    }
    warning = res.warning || null;
  } else {
    note('check', 'headless');
    const r = await launch.check(opts);
    if (r.error) { emitErr('check_error', r.error.message || r.error, opts); return 1; }
    failures = r.failures;
    diagnostics = r.diagnostics;
    errLines = r.errLines || [];
    warning = r.warning || null;
  }

  if (failures.length === 0) {
    const data = { ok: true, failures: [], diagnostics };
    if (warning) data.warning = warning;
    fmt.printLine('ok', opts.json, data);
    return 0;
  }
  recordFailure('check');
  if (opts.json) {
    const out = { ok: false, failures, errors: errLines, diagnostics };
    if (warning) out.warning = warning;
    process.stdout.write(JSON.stringify(out) + '\n');
  } else {
    const lines = [`${failures.length} script(s) failed to compile:`];
    for (const f of failures) lines.push('  ' + f);
    if (diagnostics.length) {
      lines.push('');
      for (const { file, line, message } of diagnostics) {
        lines.push(`${file}${line > 0 ? ':' + line : ''}: ${message}`);
      }
    } else if (errLines.length) {
      lines.push('', ...errLines);
    }
    process.stdout.write(lines.join('\n') + '\n');
  }
  return 1;
}

// Recent stdout/stderr from the spawned Godot process: auto-routes like every other verb
// (running game, else the editor, else whichever log is newest) since this reads a local
// file and never talks to the TCP server.
async function handleLogs(rest, opts) {
  let tail;
  if (rest.length) {
    if (rest[0] !== '--tail' || rest.length > 2) {
      emitErr('client_error', `logs: unexpected argument '${rest[0]}'`, opts);
      return 1;
    }
    const value = rest[1];
    if (!/^\d+$/.test(value || '') || Number(value) < 1) {
      emitErr('client_error', '--tail expects a positive integer', opts);
      return 1;
    }
    tail = Number(value);
  }
  note('local', opts.editor ? 'editor' : opts.game ? 'game' : 'auto');
  const r = await launch.logs({ ...opts, tail });
  if (r.ok === false) { emitErr('logs_failed', r.line, opts); return 1; }
  fmt.printLine(r.line, opts.json, { mode: r.mode, path: r.path, lines: r.lines });
  return 0;
}

async function handleServerVerb(rest, opts) {
  const { name, res } = await withInstance(rest, opts, async (source) => {
    note('lookup', source.mode);
    const registry = await fetchRegistry(source.port, tracedOptions(opts, source.mode));
    const verb = matchVerb(registry, rest);
    if (!verb) {
      throw Object.assign(clientErr(`Unknown verb: ${rest.join(' ')}. Run gdli verbs to see commands enabled in this session.`), { traceCode: 'unknown_verb' });
    }
    noteVerb(verb.name, verb.rest);

    const target = targetMode(opts, verb.meta.target);
    const dispatch = async ({ port, mode }) => {
      const sendTarget = target || mode || targetForPort(port);
      note('connect', sendTarget);
      const params = { tokens: rest };
      if (trace) params.trace = true;
      const res = await send(port, '__gdli_run', params, undefined, tracedOptions(opts, sendTarget, rest));
      if (trace && ['project', 'builtin'].includes(res.trace?.origin)) trace.event.verbOrigin = res.trace.origin;
      const actualTarget = ['game', 'editor'].includes(res.trace?.target) ? res.trace.target : null;
      note(['parse', 'lookup'].includes(res.err?.stage) ? res.err.stage : 'execute', actualTarget);
      return { name: verb.name, res };
    };
    if (opts.port != null || !target || target === source.mode) return dispatch(source);
    return withInstance(rest, opts, dispatch, target);
  });
  if (!res.ok) {
    emitErr(res.err.code, res.err.message, opts);
    return 1;
  }
  if (name === 'screenshot') {
    note('output');
    return saveScreenshot(rest, res, opts);
  }
  fmt.printOk(res.data, opts.json, res, opts.data);
  return 0;
}

async function main() {
  if (tracesCommand) {
    const args = RAW_ARGS[commandIndex] === 'help' ? ['help'] : RAW_ARGS.slice(commandIndex + 1);
    if (RAW_ARGS.includes('--json') && !args.includes('--json')) args.push('--json');
    return require('../src/traces').run(projectRoot(), args);
  }
  if (benchmarkCommand) {
    const args = RAW_ARGS[commandIndex] === 'help' ? ['help'] : RAW_ARGS.slice(commandIndex + 1);
    if (!args.length || args[0].startsWith('-')) args.unshift('help');
    if (RAW_ARGS.includes('--json') && !args.includes('--json')) args.push('--json');
    return require('../benchmark/command').run(args);
  }
  const initial = RAW_ARGS[commandIndex];
  const verb = KNOWN_HEADS.has(initial) ? initial : 'unknown';
  if (process.env.GDLI_TRACE !== '0') trace = traceStore.start(projectRoot(), verb, RAW_ARGS);
  currentSession(); // Reject an invalid playtest selection before touching instance files or a listener.
  const { opts, rest } = parseGlobals(RAW_ARGS);

  if (rest.length === 0) {
    traceStore.setIntent(trace, opts.intent, false);
    noteVerb('help', []);
    note('local', 'local');
    fmt.printLine(fmt.STATIC_USAGE, opts.json, { usage: 'offline' });
    return 0;
  }

  const head = rest[0];
  if (KNOWN_HEADS.has(head)) noteVerb(head, rest.slice(1));
  note('parse', targetMode(opts));

  if (opts.all && head !== 'kill') {
    emitErr('client_error', '--all/--both only applies to kill', opts);
    return 1;
  }
  traceStore.setIntent(trace, opts.intent, head === 'launch');

  if (head === 'help') return handleHelp(rest.slice(1), opts);
  if (head === 'verbs') return handleVerbs(rest.slice(1), opts);

  if (head === 'launch') {
    note('launch', opts.inEditor || opts.editor ? 'editor' : 'game');
    const r = await launch.launch({ ...opts, saveTiming: true });
    if (r.ok === false) { emitErr('launch_failed', r.line, opts); return 1; }
    if (r.launched) {
      if (trace) trace.event.playtestBoundary = 'start';
      logSession(opts.inEditor ? 'in-editor' : r.mode);
    }
    const { launched, reused, pid, port, session, mode, warning } = r;
    fmt.printLine(r.line, opts.json, { launched, reused, pid, port, session, mode, warning });
    return 0;
  }
  if (head === 'status') {
    note('local', 'both');
    const r = await launch.status(rest[1]);
    const evolution = require('../src/trace-dashboard-evolution').statusSummary(projectRoot(rest[1]));
    if (evolution.pendingCount) r.line += `\nEvolution: ${evolution.pendingCount} ${evolution.pendingCount === 1 ? 'proposal' : 'proposals'} awaiting approval. Run gdli traces dashboard and open Evolution to review the exact diff, then approve or reject.\nCLI: gdli-evolve status; gdli-evolve approve F-ID --revision N --candidate SHA --note "review note"`;
    if (evolution.warnings.length) r.line += '\nEvolution history needs attention: ' + evolution.warnings.join(' · ');
    fmt.printLine(r.line, opts.json, { game: r.game, editor: r.editor, session: r.session, evolution });
    return 0;
  }
  if (head === 'check') return handleCheck(opts);
  if (head === 'logs') return handleLogs(rest.slice(1), opts);
  if (head === 'kill') {
    note('local', opts.inEditor ? 'editor' : opts.all ? 'both' : opts.editor ? 'editor' : opts.game ? 'game' : 'both');
    if (opts.all) opts.game = opts.editor = false;
    const r = await launch.kill(opts);
    if (r.ok === false) { emitErr('kill_failed', r.line, opts); return 1; }
    if (trace && r.killed) trace.event.playtestBoundary = 'end';
    fmt.printLine(r.line, opts.json, { killed: !!r.killed });
    return 0;
  }
  if (head === 'install') {
    note('local', 'local');
    const r = install.install(opts, rest.slice(1));
    if (!r.ok) {
      emitErr('client_error', r.line, opts);
      return 1;
    }
    fmt.printLine(r.line, opts.json, { installed: true, dest: r.dest, evolution: r.evolution, overwrote: r.overwrote });
    return 0;
  }

  return handleServerVerb(rest, opts);
}

main()
  .then((code) => {
    process.exitCode = code || 0;
    finishTrace(process.exitCode);
  })
  .catch((e) => {
    const json = process.argv.includes('--json');
    const code = e.code || 'client_error';
    recordFailure(e.traceCode || code);
    finishTrace(1);
    fmt.printErr(code, e.message, json);
    process.exitCode = 1;
  })
  .finally(() => {
    if (!tracesCommand && ['launch', 'kill'].includes(RAW_ARGS[commandIndex])) {
      try {
        if (diagnostics.issues(projectRoot()).length) process.stderr.write(diagnostics.notice + '\n');
      } catch { /* Reporting must preserve gameplay output and exit status. */ }
    }
  });
