const { send, projectRoot } = require('./client');
const { discover } = require('./discovery');

function targetMode(opts, target) {
  if (opts.game) return 'game';
  if (opts.editor) return 'editor';
  return target === 'game' || target === 'editor' ? target : null;
}

async function findInstance(opts, target) {
  const mode = targetMode(opts, target);
  if (opts.port != null) return { port: opts.port, mode };
  const root = projectRoot(opts.cwd);
  for (const candidate of mode ? [mode] : ['game', 'editor']) {
    const instance = await discover(root, candidate);
    if (instance) return instance;
  }
  return null;
}

async function fetchRegistry(port, sendOpts) {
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

module.exports = { fetchRegistry, matchVerb, findInstance, targetMode, clientErr };
