const { send, resolvePorts, projectRoot } = require('./client');
const { discover } = require('./discovery');

let discoveredPorts;
const pinned = new Map();
function instancePorts() {
  discoveredPorts ??= resolvePorts(process.cwd());
  return discoveredPorts;
}

// Another launch can replace the shared discovery file before this command is sent.
function rememberLaunch(mode, port) {
  instancePorts()[mode] = port;
  pinned.set(mode, { mode, port });
}

function targetMode(opts, target) {
  if (opts.game) return 'game';
  if (opts.editor) return 'editor';
  return target === 'game' || target === 'editor' ? target : null;
}

async function runningInstance(mode) {
  for (const candidate of mode ? [mode] : ['game', 'editor']) {
    if (pinned.has(candidate)) return pinned.get(candidate);
    const instance = await discover(projectRoot(), candidate);
    if (instance) {
      rememberLaunch(candidate, instance.port);
      return instance;
    }
  }
  return null;
}

async function fetchRegistry(opts, sendOpts) {
  const port = await resolvePort('auto', opts);
  const res = await send(port, 'verbs', {}, undefined, sendOpts);
  if (!res.ok) {
    const e = new Error((res.err && res.err.message) || 'failed to fetch registry');
    e.code = (res.err && res.err.code) || 'list_failed';
    throw e;
  }
  return res.data;
}

// Greedily match the longest registered verb name that is a prefix of the argv tokens.
// Node uses this only to choose the target instance; the server parses the command itself.
function matchVerb(registry, tokens) {
  const names = new Set(registry.map((v) => v.name));
  let best = null;
  for (let n = tokens.length; n >= 1; n--) {
    const candidate = tokens.slice(0, n).join(' ');
    if (names.has(candidate)) {
      best = { name: candidate, rest: tokens.slice(n) };
      break;
    }
  }
  if (!best) return null;
  best.meta = registry.find((v) => v.name === best.name);
  return best;
}

function clientErr(message) {
  const e = new Error(message);
  e.client = true;
  return e;
}

// Resolve the port for a verb given its target policy + global overrides.
async function resolvePort(target, opts) {
  if (opts.port != null) return opts.port;
  const mode = targetMode(opts, target);
  const up = await runningInstance(mode);
  if (up) return up.port;
  const e = clientErr(mode ? `${mode} instance not running (gdli launch)` : 'no instance running (gdli launch)');
  e.code = 'no_instance';
  throw e;
}

module.exports = { fetchRegistry, matchVerb, resolvePort, runningInstance, targetMode, instancePorts, rememberLaunch, clientErr };
