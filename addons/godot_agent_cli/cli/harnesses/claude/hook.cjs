// Self-contained so Claude can load the plugin from its own plugin cache.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');

function locator(session, home = os.homedir()) {
  const key = createHash('sha256').update(session).digest('hex');
  return path.join(home, '.gdli', 'transcript-paths', 'claude', key);
}

function agentKey(agent) {
  return typeof agent === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(agent) ? agent : 'main';
}

function remember(session, agent, file, home) {
  const dir = locator(session, home);
  const dest = path.join(dir, agentKey(agent) + '.json');
  const pointer = JSON.stringify(file);
  try { if (fs.readFileSync(dest, 'utf8') === pointer) return; } catch {}
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  const tmp = dest + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, pointer, {flag:'wx', mode:0o600});
    fs.renameSync(tmp, dest);
  } finally { fs.rmSync(tmp, {force:true}); }
}

function hook(input, home) {
  if (input.hook_event_name !== 'PreToolUse' || !['Bash', 'PowerShell'].includes(input.tool_name)) return;
  const command = input.tool_input?.command;
  if (typeof command !== 'string' || !command || input.tool_input.dangerouslyDisableSandbox) return;
  if (typeof input.tool_use_id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(input.tool_use_id) ||
      typeof input.session_id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(input.session_id)) return;
  // Bind only the first, literal GDLI invocation. Quoted shell examples,
  // substitutions, compound tails and scripts that launch GDLI are untouched.
  const direct = /^\s*(?:&\s+)?(?:gdli(?:\.cmd|\.exe)?|node(?:\.exe)?\s+("[^"\r\n]+"|'[^'\r\n]+'|[A-Za-z0-9._:/\\-]+))(?=\s|$)/i.exec(command);
  if (!direct || command.slice(direct[0].length).trimStart().startsWith('--gdli-trace-call=')) return;
  if (direct[1]) {
    const script = direct[1].replace(/^["']|["']$/g, '');
    const entry = path.resolve(typeof input.cwd === 'string' ? input.cwd : '.', script).replace(/\\/g, '/');
    if (!/(?:\/addons\/godot_agent_cli|\/node_modules\/godot-agent-cli)\/cli\/bin\/gdli\.js$/i.test(entry)) return;
  }
  // Auto mode may deny rewritten arguments. Observation must never deny or
  // approve a user's shell command; retain native effort and session grouping.
  if (input.permission_mode === 'auto') return;
  const agent = agentKey(input.agent_id);
  if (typeof input.transcript_path === 'string' && path.isAbsolute(input.transcript_path)) {
    const main = input.transcript_path;
    const file = agent === 'main' || path.basename(main) === 'agent-' + agent + '.jsonl' ? main :
      path.join(path.dirname(main), input.session_id, 'subagents', 'agent-' + agent + '.jsonl');
    remember(input.session_id, agent, file, home);
  }
  const token = Buffer.from(JSON.stringify([input.session_id, input.tool_use_id, agent, input.effort?.level])).toString('base64url');
  const commandWithId = direct[0] + ' --gdli-trace-call=' + token + command.slice(direct[0].length);
  return {hookSpecificOutput: {hookEventName:'PreToolUse', updatedInput:{...input.tool_input, command:commandWithId}}};
}

if (require.main === module) {
  try {
    const result = hook(JSON.parse(fs.readFileSync(0, 'utf8')));
    if (result) process.stdout.write(JSON.stringify(result));
  } catch { /* A trace integration must never change gameplay on error. */ }
}
module.exports = {hook, locator, agentKey};
