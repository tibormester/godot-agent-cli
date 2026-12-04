const fs = require('node:fs');
const path = require('node:path');
const { validSession } = require('./sessions');

// These are the IDs the harnesses give their shell subprocesses. A process
// marker alone identifies a host, never a conversation or a specific command.
const harnesses = {
  codex: { label: 'Codex', session: 'CODEX_THREAD_ID', marker: env => Boolean(env.CODEX_TOOL_CALL_ID) || env.CODEX_CI === '1' },
  claude: { label: 'Claude Code', session: 'CLAUDE_CODE_SESSION_ID', marker: env => env.CLAUDECODE === '1' },
  opencode: { label: 'OpenCode', session: 'OPENCODE_SESSION_ID', marker: env => env.OPENCODE === '1' },
  pi: { label: 'Pi', session: 'PI_SESSION_ID', marker: env => env.PI_CODING_AGENT === 'true' || env.AI_AGENT === 'pi' },
};

function labelFor(harness) {
  if (harness === 'human') return 'GDLI session';
  return Object.hasOwn(harnesses, harness) ? harnesses[harness].label : 'Unidentified harness';
}

function safeId(value) {
  return /^[A-Za-z0-9_.:-]{1,160}$/.test(value || '') ? value : undefined;
}

const adapters = {
  codex: () => require('./trace-codex'),
  pi: () => require('./trace-pi'),
  claude: () => require('./trace-claude'),
  opencode: () => require('./trace-opencode')
};

function captureIdentity(env = process.env) {
  const identity = harnessIdentity(env);
  const {harness, threadId} = identity;
  if (!threadId || !Object.hasOwn(adapters, harness)) return identity;
  const nativeId = harness === 'codex' ? threadId : threadId.slice(harness.length + 1);
  const details = adapters[harness]().capture(env, nativeId);
  if (typeof details?.toolCallId === 'string' && /^[a-zA-Z0-9_.:|/+=-]{1,512}$/.test(details.toolCallId)) {
    identity.toolCallId = details.toolCallId;
  }
  identity.agentMetadata = require('./trace-metadata').cleanMetadata(details);
  return identity;
}

function harnessIdentity(env = process.env) {
  let gdliSession;
  try { gdliSession = validSession(env.GDLI_SESSION || 'default'); }
  catch { /* The CLI reports invalid selections; never attribute them to the default session. */ }
  const fallback = (diagnostic, harness = 'human') => ({ harness, gdliSession, diagnostic });
  const requested = env.GDLI_HARNESS;
  if (requested === 'human') return fallback('Using the selected human workflow.');
  if (requested && !Object.hasOwn(harnesses, requested)) {
    return fallback('Unknown GDLI_HARNESS. Choose codex, claude, opencode, pi or human.', 'unknown');
  }
  const entries = Object.entries(harnesses);
  const matches = entries.filter(([, spec]) => env[spec.session] || spec.marker(env));
  if (!requested && matches.length > 1) {
    return fallback('Multiple harness environments detected. Set GDLI_HARNESS to the active harness.', 'unknown');
  }
  const harness = requested || matches[0]?.[0];
  if (!harness) return fallback('No supported harness detected. The report groups calls by GDLI playtest session.');
  const spec = harnesses[harness];
  const id = safeId(env[spec.session]);
  // Keep historic Codex references and aliases. Namespace other vendors' IDs
  // so two providers cannot accidentally share a burst, intent or review gate.
  const threadId = !id || harness === 'codex' ? id : harness + ':' + id;
  const toolCallId = harness === 'codex' ? safeId(env.CODEX_TOOL_CALL_ID) : undefined;
  const diagnostic = !id ? spec.label + ' did not supply a usable ' + spec.session + '. Using GDLI playtest grouping.' : undefined;
  return { harness, gdliSession, threadId, toolCallId, diagnostic };
}

// Only inspect PATH on an explicit status request. Looking up a runner must
// neither execute it nor prompt for credentials (and never slow down capture).
function runnerStatus({ harness }, env = process.env) {
  if (!Object.hasOwn(harnesses, harness)) return null;
  const windows = process.platform === 'win32';
  const extensions = windows ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const searchPath = env.PATH ?? env.Path;
  for (const dir of (searchPath ? searchPath.split(path.delimiter) : [])) {
    for (const ext of extensions) {
      const file = path.resolve(dir.replace(/^"(.*)"$/, '$1'), harness + ext);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (!windows) fs.accessSync(file, fs.constants.X_OK);
        return { command:harness, available:true, path:file };
      } catch { /* Keep looking when a PATH entry is missing or inaccessible. */ }
    }
  }
  return { command:harness, available:false, diagnostic:labelFor(harness) + ' executable was not found on PATH. Manual review is available.' };
}

module.exports = {harnessIdentity, captureIdentity, runnerStatus, labelFor, adapters};
