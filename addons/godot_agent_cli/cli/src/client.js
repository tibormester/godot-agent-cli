const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { currentSession, sessionDir, matchesIdentity } = require('./sessions');

const HOST = '127.0.0.1';
const LOOPBACK_RETRY_AFTER_MS = 400;
const PORT_GAME = parseInt(process.env.GDLI_PORT_GAME, 10) || 9900;
const PORT_EDITOR = parseInt(process.env.GDLI_PORT_EDITOR, 10) || 9910;
const verified = new Map();
let connectRetryCount = 0;

function probe(port, host = HOST, timeout = 600) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (up) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(up);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

function send(port, cmd, params = {}, host = HOST, opts = {}) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const expect = opts.expect ?? (cmd === '__gdli_ready' || cmd === '__gdli_shutdown' ? undefined : verified.get(port));
    const request = JSON.stringify({ id, cmd, params, expect, ...(opts.onTrace && {trace:true}) }) + '\n';
    const chunks = [];
    let sock;
    let settled = false;
    let warned = false;
    let retried = false;
    let connected = false;
    const timeoutMs = Math.max(1, Number(opts.timeoutMs ?? 30000));
    const warningMs = Math.max(0, Number(opts.warningMs ?? 0));
    const settleAllowanceMs = Math.max(0, Number(opts.settleAllowanceMs ?? 0));
    const startedAt = performance.now();
    const elapsedMs = () => Math.round(performance.now() - startedAt);
    let warningTimer = null;
    let connectTimer = null;
    const finish = () => {
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(connectTimer);
      if (warningTimer) clearTimeout(warningTimer);
      sock?.destroy();
    };
    const fail = (e) => {
      if (settled) return;
      finish();
      reject(e);
    };
    const timeout = () => {
      const error = new Error(`request timed out after ${timeoutMs}ms waiting for ${connected ? 'a response' : 'a connection'}`);
      error.traceCode = 'timeout';
      fail(error);
    };
    const deadlineTimer = setTimeout(timeout, timeoutMs);
    if (warningMs > 0) {
      warningTimer = setTimeout(() => {
        if (settled) return;
        warned = true;
        if (opts.onWarning) opts.onWarning(elapsedMs(), { settleAllowanceMs });
      }, warningMs);
    }
    function onData(chunk) {
      if (performance.now() - startedAt >= timeoutMs) return timeout();
      const idx = chunk.indexOf('\n');
      if (idx === -1) {
        chunks.push(chunk);
        return;
      }
      chunks.push(chunk.slice(0, idx));
      const line = chunks.join('');
      finish();
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        return reject(new Error('invalid response from server: ' + line));
      }
      if (warned && msg && typeof msg === 'object') {
        msg.warning = msg.warning || {
          code: 'slow_command',
          elapsed_ms: elapsedMs(),
          settle_allowance_ms: settleAllowanceMs,
        };
      }
      if (opts.onTrace) opts.onTrace(msg?.trace);
      resolve(msg);
    }

    function retry(attempt) {
      // A fresh local socket can recover a dropped handshake. After connect, the
      // game may already have executed the request, so never resend it.
      if (settled || retried || connected || sock !== attempt || host !== HOST ||
          performance.now() - startedAt >= timeoutMs) return false;
      retried = true;
      connectRetryCount++;
      clearTimeout(connectTimer);
      attempt.destroy();
      dial();
      return true;
    }

    function dial() {
      const attempt = new net.Socket();
      sock = attempt;
      attempt.setEncoding('utf8');
      attempt.once('error', (error) => {
        if (settled || sock !== attempt) return;
        if (error.code === 'ETIMEDOUT' && retry(attempt)) return;
        fail(error);
      });
      attempt.on('data', (chunk) => {
        if (!settled && sock === attempt) onData(chunk);
      });
      attempt.once('close', () => {
        if (!settled && sock === attempt) fail(new Error('connection closed before response'));
      });
      if (!retried && host === HOST && timeoutMs > LOOPBACK_RETRY_AFTER_MS) {
        connectTimer = setTimeout(() => retry(attempt), LOOPBACK_RETRY_AFTER_MS);
      }
      try {
        attempt.connect(port, host, () => {
          if (settled || sock !== attempt) return;
          if (performance.now() - startedAt >= timeoutMs) return timeout();
          connected = true;
          clearTimeout(connectTimer);
          attempt.write(request);
        });
      } catch (error) {
        if (error.code !== 'ETIMEDOUT' || !retry(attempt)) fail(error);
      }
    }
    dial();
  });
}

// Walk up from cwd to the dir containing project.godot (the Godot project root).
function projectRoot(cwd) {
  let dir = path.resolve(cwd || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(dir, 'project.godot'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(cwd || process.cwd());
    dir = parent;
  }
}

// Resolve this project's game/editor ports from the per-mode port files the server writes,
// falling back to the fixed defaults when no file is present.
function resolvePorts(cwd, session = currentSession()) {
  const root = projectRoot(cwd);
  const read = (mode, fallback) => {
    try {
      const v = Number(fs.readFileSync(path.join(sessionDir(root, session), `${mode}.port`), 'utf8').trim());
      return Number.isInteger(v) && v > 0 && v <= 65535 ? v : null;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return session === 'default' ? fallback : null;
    }
  };
  return { game: read('game', PORT_GAME), editor: read('editor', PORT_EDITOR) };
}

async function identify(port, expected, timeoutMs = 1000, checkLegacy = false) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const reply = await send(port, '__gdli_ready', {}, undefined, { timeoutMs }).catch(() => null);
  const data = reply?.data;
  if (checkLegacy && reply?.ok && data?.project == null && data?.session == null &&
      data?.mode === expected.mode && data.port === port && Number.isInteger(data.pid) && typeof data.launch_id === 'string') {
    throw new Error(`the ${expected.mode} on port ${port} is running an older GDLI addon. Run 'gdli install' and restart Godot to enable session-aware discovery`);
  }
  if (!reply?.ok || !matchesIdentity(reply.data, { ...expected, port })) return null;
  verified.set(port, reply.data);
  return reply.data;
}

module.exports = {
  probe, send, identify, HOST, PORT_GAME, PORT_EDITOR, projectRoot, resolvePorts,
  getConnectRetryCount: () => connectRetryCount,
};
