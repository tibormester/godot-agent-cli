const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { once } = require('events');
const fs = require('fs');
const path = require('path');
const { send, identify, projectRoot } = require('./client');
const { discover } = require('./discovery');
const { currentSession, sessionDir, canonicalProject } = require('./sessions');
const timing = require('./timing');
const { terminateProcess, killTracked, withModeLock, readOwner, writeOwner, removeOwner, checkLegacy, isRunning } = require('./processes');

const WINDOWS_GODOT =
  'C:\\Program Files (x86)\\Godot\\Godot_v4.7-stable_mono_win64\\Godot_v4.7-stable_mono_win64\\Godot_v4.7-stable_mono_win64.exe';
const DEFAULT_GODOT = process.env.GODOT_BIN ||
  (process.platform === 'win32' && fs.existsSync(WINDOWS_GODOT) ? WINDOWS_GODOT : 'godot');

const BACKGROUND_FEATURE = 'gdli_background';
const BACKGROUND_HEADER = '; GDLI temporary window settings for ';
const BACKGROUND_SETTINGS = [
  '[display]',
  `window/size/no_focus.${BACKGROUND_FEATURE}=true`,
  `window/size/always_on_top.${BACKGROUND_FEATURE}=false`,
  `window/size/mode.${BACKGROUND_FEATURE}=0`,
  '',
].join('\n');

async function launch(opts) {
  const root = projectRoot(opts.cwd);
  const session = opts.session || currentSession();
  if (opts.inEditor) {
    const editor = await launch({ ...opts, inEditor: false, editor: true, game: false });
    if (!editor.ok) return editor;
    const res = await send(editor.port, 'play', {}, undefined, timing.sendOptions(opts, 'editor'));
    const line = res.ok ? `${editor.line}\neditor: play started` : `play failed: ${res.err?.message}`;
    return { ...editor, line, ok: !!res.ok };
  }

  const mode = opts.editor ? 'editor' : 'game';
  return withModeLock(root, mode, session, async () => {
    const owner = readOwner(root, mode, session);
    const liveOwner = owner && isRunning(owner.pid);
    if (owner && !liveOwner) removeOwner(root, mode, session, owner.launch_id);
    const existing = await discover(root, mode, session);
    if (existing) {
      const line = `warning: ${mode} already running in session '${session}' (pid=${existing.pid} port=${existing.port}). Reusing it with its current settings.`;
      return { ...existing, ok: true, launched: false, reused: true, warning: 'already_running', line };
    }
    if (liveOwner) {
      return { ok: false, line: `session '${session}' has a tracked ${mode} (PID ${owner.pid}) that did not confirm its identity. Inspect or close that process before relaunching.` };
    }
    checkLegacy(root, mode, session);
    if (opts.saveTiming) {
      timing.saveSessionTiming(root, mode, {
        timeoutMs: opts.timeoutMs ?? timing.DEFAULT_TIMEOUT_MS,
        warningMs: opts.warningMs ?? timing.DEFAULT_WARNING_MS,
      }, session);
    }
    if (mode === 'game' && !opts.headless && !opts.foreground && fs.existsSync(path.join(root, 'project.godot'))) {
      return withModeLock(root, 'startup-window', 'default', () => launchNew(root, mode, session, opts, true));
    }
    return launchNew(root, mode, session, opts);
  });
}

function stageBackgroundOverride(file, dir, launchId) {
  // Godot shows its first window before any game script can change its focus flag.
  const contents = `${BACKGROUND_HEADER}${launchId}\n${BACKGROUND_SETTINGS}`;
  const staging = path.join(dir, `window-${launchId}.cfg`);
  let staged = false;
  try {
    const existing = readSmallFile(file);
    const previousId = existing?.slice(BACKGROUND_HEADER.length, BACKGROUND_HEADER.length + 36);
    if (previousId && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(previousId) &&
        existing === `${BACKGROUND_HEADER}${previousId}\n${BACKGROUND_SETTINGS}`) {
      // Retire a generated file left by an interrupted launch.
      removeBackgroundOverride(file, existing);
    }
    // Publish the complete file in one operation. An existing file is never overwritten.
    fs.writeFileSync(staging, contents, { flag: 'wx', mode: 0o600 });
    staged = true;
    fs.linkSync(staging, file);
    return contents;
  } catch (error) {
    if (!['EEXIST', 'EACCES', 'EPERM', 'EROFS', 'EXDEV', 'ENOTSUP', 'ENOSYS'].includes(error.code)) throw error;
    // An existing override or a filesystem without hard links still allows runtime placement.
  } finally {
    if (staged) fs.rmSync(staging, { force: true });
  }
}

function readSmallFile(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 512) return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
  }
}

function removeBackgroundOverride(file, contents) {
  if (!contents || readSmallFile(file) !== contents) return;
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    if (!['EACCES', 'EPERM', 'EBUSY', 'EROFS'].includes(error.code)) throw error;
  }
}

async function launchNew(root, mode, session, opts, background = false) {
  const godot = opts.godot || DEFAULT_GODOT;
  const args = [];
  if (opts.headless) args.push('--headless');
  args.push('--path', root);
  if (mode === 'editor') args.push('-e');
  else if (opts.scene) args.push(opts.scene);

  const dir = sessionDir(root, session);
  const logPath = path.join(dir, `launch-${mode}.log`);
  const launchId = randomUUID();
  const portFile = path.join(dir, `${mode}-${launchId}.port`);
  const overridePath = path.join(root, 'override.cfg');
  fs.writeFileSync(portFile, '', { flag: 'wx' });
  let override;
  let retainReservation = false;
  let watcher;
  let wake;
  try {
    if (background) override = stageBackgroundOverride(overridePath, dir, launchId);
    const env = { ...process.env, GDLI_SESSION: session, GDLI_LAUNCH_MODE: mode, GDLI_LAUNCH_ID: launchId,
      GDLI_TRANSIENT: opts.headless && opts.transient ? '1' : '0',
      GDLI_BACKGROUND_LAUNCH: background ? '1' : '0', GDLI_WINDOW_OVERRIDE: override || '' };
    if (override) {
      env.GODOT_EDITOR_CUSTOM_FEATURES = [env.GODOT_EDITOR_CUSTOM_FEATURES, BACKGROUND_FEATURE].filter(Boolean).join(',');
    }
    const child = await startChild(godot, args, logPath, env);
    const record = { project: canonicalProject(root), session, mode, launch_id: launchId, pid: child.pid, port: null };
    try {
      writeOwner(root, mode, session, record);
    } catch (error) {
      if (child.exitCode == null && child.signalCode == null) await terminateProcess(child.pid);
      throw error;
    }
    const tag = opts.headless ? `${mode} (headless)` : mode;
    // Godot publishes its port as soon as it listens. Keep polling as a fallback
    // for filesystems that don't deliver change notifications and for early exits.
    try {
      watcher = fs.watch(portFile, { persistent: false }, () => wake?.());
      watcher.on('error', () => watcher.close());
    } catch { /* polling still works */ }
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      if (child.exitCode != null || child.signalCode != null) {
        removeOwner(root, mode, session, launchId);
        return { line: `${mode} exited during launch (check ${logPath})`, ok: false };
      }
      const port = Number(fs.readFileSync(portFile, 'utf8').trim());
      const data = await identify(port, record, Math.min(1000, deadline - Date.now()));
      if (data) {
        writeOwner(root, mode, session, { ...record, port });
        return { ...data, line: `launched ${tag} in session '${session}' pid=${child.pid} port=${port}`, ok: true, launched: true, reused: false };
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 150);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = null;
    }
    if (opts.transient) {
      if (child.exitCode == null && child.signalCode == null) await terminateProcess(child.pid);
      removeOwner(root, mode, session, launchId);
    } else {
      retainReservation = true; // A delayed engine may still report its endpoint for a later stop.
    }
    return { line: `${tag} pid=${child.pid} did not confirm readiness within 40s (check ${logPath})`, ok: false };
  } finally {
    watcher?.close();
    removeBackgroundOverride(overridePath, override);
    if (!retainReservation) fs.rmSync(portFile, { force: true });
  }
}

async function startChild(godot, args, logPath, env) {
  // The official Windows console wrapper runs the engine in another process.
  if (process.platform === 'win32' && /^godot(?:_v[\w.+-]+)?_console\.exe$/i.test(path.basename(godot))) {
    const engine = godot.replace(/_console\.exe$/i, '.exe');
    if (fs.existsSync(engine)) godot = engine;
  }
  const fd = fs.openSync(logPath, 'w');
  let child;
  try {
    child = spawn(godot, args, {
      detached: true, stdio: ['ignore', fd, fd], env,
    });
    await once(child, 'spawn');
  } finally {
    fs.closeSync(fd);
  }
  child.unref();
  return child;
}

async function status(pathArg) {
  const root = projectRoot(pathArg || process.cwd());
  const session = currentSession();
  const [game, editor] = await Promise.all(['game', 'editor'].map((mode) => discover(root, mode, session)));
  const line = [
    `project: ${root}`,
    `session: ${session}`,
    `game: ${game ? `up (${game.port})` : 'down'}`,
    `editor: ${editor ? `up (${editor.port})` : 'down'}`,
  ].join('\n');
  return { line, session, game: !!game, editor: !!editor };
}

async function kill(opts) {
  const root = projectRoot(opts.cwd);
  if (opts.inEditor) {
    const editor = await discover(root, 'editor');
    if (editor) {
      const res = await send(editor.port, 'stop', {}, undefined, timing.sendOptions(opts, 'editor'));
      return { ok: res.ok, killed: res.ok, line: res.ok ? 'editor: stopped game' : `stop failed: ${res.err?.message}` };
    }
    return { line: 'editor not running' };
  }
  const modes = opts.editor ? ['editor'] : opts.game ? ['game'] : ['editor', 'game'];
  const lines = [];
  let ok = true;
  let killed = false;
  for (const mode of modes) {
    try {
      const result = await killTracked(root, mode);
      if (!result) continue;
      killed ||= result.killed;
      lines.push(result.killed ? `stopped ${mode} (pid ${result.pid})` : `${mode} pid ${result.pid} already exited (cleaned up)`);
    } catch (error) {
      ok = false;
      lines.push(error.message);
    }
  }
  return { ok, killed, line: lines.join('\n') || `no GDLI-owned process to stop in session '${currentSession()}'` };
}

function isFailureList(value) {
  return Array.isArray(value) && value.every((file) => typeof file === 'string' && file.length > 0);
}

function isDiagnosticList(value) {
  return Array.isArray(value) && value.every((entry) =>
    entry && typeof entry.file === 'string' && entry.file.length > 0 &&
    (entry.line === null || Number.isInteger(entry.line)) && typeof entry.message === 'string'
  );
}

// Last n non-empty-trailing lines of a text file, or null if it doesn't exist.
function tailLines(filePath, n) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-n);
}

// Recent stdout/stderr from the spawned Godot process for this session (game or editor),
// captured by startChild() into launch-<mode>.log. Same auto-routing as every other verb:
// prefers the running game, falls back to the editor, and falls back further to whichever
// log file is newest when neither is currently up (e.g. right after a crashed launch).
async function logs(opts) {
  const root = projectRoot(opts.cwd);
  const session = currentSession();
  const tail = Number.isInteger(opts.tail) && opts.tail > 0 ? opts.tail : 50;
  const dir = sessionDir(root, session);

  let mode = opts.editor ? 'editor' : opts.game ? 'game' : null;
  if (!mode) {
    const [game, editor] = await Promise.all(['game', 'editor'].map((m) => discover(root, m, session)));
    mode = game ? 'game' : editor ? 'editor' : null;
  }
  if (!mode) {
    let newest = null;
    for (const m of ['game', 'editor']) {
      try {
        const stat = fs.statSync(path.join(dir, `launch-${m}.log`));
        if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { mode: m, mtimeMs: stat.mtimeMs };
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    mode = newest?.mode;
  }
  if (!mode) {
    return { ok: false, line: `no logs found for session '${session}' (nothing has been launched yet)` };
  }

  const logPath = path.join(dir, `launch-${mode}.log`);
  const lines = tailLines(logPath, tail);
  if (lines === null) {
    return { ok: false, line: `no log file for ${mode} (${logPath})` };
  }
  const line = lines.length ? lines.join('\n') : '(empty)';
  return { ok: true, mode, path: logPath, lines, line };
}

// Headless compile-check fallback for `gdli check` when no instance is running: boot Godot with the
// bundled checker script and parse its JSON sentinel + the engine's parse-error text (file:line).
async function check(opts) {
  const root = projectRoot(opts.cwd);
  const godot = opts.godot || DEFAULT_GODOT;
  const checkerDisk = path.join(root, 'addons', 'godot_agent_cli', 'tools', 'check.gd');
  if (!fs.existsSync(checkerDisk)) {
    return { error: `checker missing (${checkerDisk}); run 'gdli install'` };
  }
  const r = await runGodotCheck(godot, root, opts);
  if (r.error) {
    if (r.error.code === 'ENOENT') return { error: `Godot binary not found: ${godot} (set GODOT_BIN or --godot)` };
    return { error: `check failed to run: ${r.error.message}` };
  }
  return parseCheckResult(r);
}

function parseCheckResult(r) {
  const checkerError = (reason) => {
    const detail = r.stderr.trim().split(/\r?\n/).slice(-8).join('\n');
    return { error: detail ? `${reason}\n${detail}` : reason };
  };
  if (r.signal) return checkerError(`checker terminated by ${r.signal}`);
  if (r.code !== 0 && r.code !== 1) return checkerError(`checker exited with status ${r.code}`);
  const prefix = 'GDLI_CHECK_RESULT:';
  const results = r.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix));
  if (results.length === 0) return checkerError('checker produced no result');
  if (results.length > 1) return checkerError('checker produced multiple results');
  let payload;
  try {
    payload = JSON.parse(results[0].slice(prefix.length));
  } catch {
    return checkerError('checker produced invalid result JSON');
  }
  const failures = Array.isArray(payload) ? payload : payload?.failures;
  const diagnostics = Array.isArray(payload) ? [] : payload?.diagnostics;
  if (!isFailureList(failures)) return checkerError('checker returned an invalid list of failing scripts');
  if (!isDiagnosticList(diagnostics)) return checkerError('checker returned invalid script diagnostics');
  if (r.code !== (failures.length ? 1 : 0)) {
    return checkerError(`checker exited with status ${r.code} but reported ${failures.length} failing scripts`);
  }
  // Keep the message + its location line; drop the checker's own stack frames ([N] … check_lib.gd).
  const errLines = (r.stderr || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() && /SCRIPT ERROR|Parse Error|at: GDScript::reload/i.test(l));
  return { failures, diagnostics, errLines, warning: r.warning };
}

function runGodotCheck(godot, root, opts) {
  return new Promise((resolve) => {
    const timeoutMs = opts.timeoutMs ?? 120000;
    const warningMs = Math.max(0, Number(opts.warningMs ?? 0));
    const child = spawn(
      godot,
      ['--headless', '--path', root, '--script', 'res://addons/godot_agent_cli/tools/check.gd'],
      { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    let warned = false;
    const startedAt = Date.now();
    const warningTimer = warningMs > 0 ? setTimeout(() => {
      if (settled) return;
      warned = true;
      if (!opts.json) process.stderr.write(`warning: command still running after ${Date.now() - startedAt}ms\n`);
    }, warningMs) : null;
    const timeoutTimer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      if (warningTimer) clearTimeout(warningTimer);
      let message = `request timed out after ${timeoutMs}ms`;
      try {
        await terminateProcess(child.pid);
      } catch (error) {
        message += `. Could not verify termination of the checker tree (PID ${child.pid}): ${error.message}`;
        // The child handle still lets us stop the checker itself if a tree operation failed.
        try { child.kill('SIGKILL'); } catch (killError) { message += ` (${killError.message})`; }
      }
      resolve({ error: new Error(message) });
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (warningTimer) clearTimeout(warningTimer);
      resolve({ error });
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (warningTimer) clearTimeout(warningTimer);
      resolve({
        code,
        signal,
        stdout,
        stderr,
        warning: warned ? { code: 'slow_command', elapsed_ms: Date.now() - startedAt } : undefined,
      });
    });
  });
}

module.exports = { launch, status, kill, check, logs, parseCheckResult, isFailureList, isDiagnosticList, projectRoot, DEFAULT_GODOT };
