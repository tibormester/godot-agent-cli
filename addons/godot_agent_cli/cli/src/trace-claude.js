const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {binding} = require('./trace-shell-binding');
const {agentKey, locator} = require('../harnesses/claude/hook.cjs');
const {scanTree, mergeTrees} = require('./trace-session-tree');
const {publicText} = require('./trace-public');

function pointer(file) {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof p === 'string' && path.isAbsolute(p) && p.endsWith('.jsonl') ? p : undefined;
  } catch {}
}

// Claude flushes messages asynchronously. Inspect only the tail of the named
// transcript and require the exact tool use, including on subagent runs.
function callSettings(file, session, call) {
  if (!file) return {};
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return {};
    const size = Math.min(stat.size, 256 * 1024);
    const bytes = Buffer.alloc(size);
    const n = fs.readSync(fd, bytes, 0, size, stat.size - size);
    for (const line of bytes.toString('utf8', 0, n).split('\n').reverse()) {
      if (!line.includes(call)) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.sessionId === session && row.type === 'assistant' && Array.isArray(row.message?.content) &&
          row.message.content.some(block => block?.type === 'tool_use' && block.id === call && ['Bash','PowerShell'].includes(block.name))) {
        return {model:row.message.model, reasoning:row.effort};
      }
    }
  } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
  return {};
}

function capture(env, session, home) {
  const b = binding(env);
  if (!b || b.session !== session) return {reasoning:env.CLAUDE_EFFORT};
  const file = pointer(path.join(locator(session, home), agentKey(b.agent) + '.json'));
  const settings = callSettings(file, session, b.call);
  return {toolCallId:b.call, model:settings.model, reasoning:settings.reasoning || b.effort || env.CLAUDE_EFFORT};
}

async function readSession(session, wanted, options = {}) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(session) || !wanted.size) return {matches:new Map(), timeline:[]};
  const dir = locator(session, options.userHome);
  const files = new Set();
  async function directories(dir) {
    try { return await fs.promises.readdir(dir, {withFileTypes:true}); } catch { return []; }
  }
  for (const item of await directories(dir)) {
    if (!item.isFile() || !item.name.endsWith('.json')) continue;
    const file = pointer(path.join(dir, item.name));
    if (file) files.add(file);
  }
  // A deleted pointer or a session moved to the local Claude store is
  // recoverable. Directory enumeration never opens unrelated conversations.
  const root = path.join(options.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const scan = async file => {
    try {
      return await scanTree(file, wanted, row => {
        if (row?.sessionId !== session || !row.uuid) return;
        const m = row.message, role = row.type;
        const node = {id:row.uuid, parent:row.parentUuid, at:row.timestamp};
        if (!m || !['assistant','user'].includes(role) || row.isMeta || row.isCompactSummary || row.isApiErrorMessage) {
          node.boundary = row.subtype === 'compact_boundary' || Boolean(row.isCompactSummary);
          return node;
        }
        node.role = role;
        const blocks = Array.isArray(m.content) ? m.content : [];
        const uses = blocks.filter(b => b?.type === 'tool_use');
        node.calls = uses.filter(b => ['Bash','PowerShell'].includes(b.name)).map(b => b.id);
        node.foreign = uses.length !== node.calls.length;
        node.results = blocks.filter(b => b?.type === 'tool_result').map(b => ({id:b.tool_use_id, failed:b.is_error === true}));
        const content = typeof m.content === 'string' ? [m.content] : blocks.filter(b => b?.type === 'text').map(b => b.text);
        for (const text of content) {
          if (typeof text !== 'string' || /<\/?(?:system-reminder|local-command|command-message|task-notification|teammate-message)\b/i.test(text)) continue;
          node.text = publicText(text, role === 'user');
          if (node.text) break;
        }
        return node;
      });
    } catch { return {matches:new Map(), timeline:[]}; }
  };
  const trees = [];
  for (const f of files) trees.push(await scan(f));
  const combined = mergeTrees(trees);
  if (combined.matches.size === wanted.size) return combined;
  for (const project of await directories(root)) {
    if (!project.isDirectory()) continue;
    const base = path.join(root, project.name);
    const main = path.join(base, session + '.jsonl');
    if (!files.has(main) && fs.existsSync(main)) { trees.push(await scan(main)); files.add(main); }
    const agents = path.join(base, session, 'subagents');
    for (const item of await directories(agents)) {
      if (!item.isFile() || !/^agent-[A-Za-z0-9_-]+\.jsonl$/.test(item.name)) continue;
      const f = path.join(agents, item.name);
      if (!files.has(f)) { trees.push(await scan(f)); files.add(f); }
    }
  }
  return mergeTrees(trees);
}

module.exports = {capture, readSession};
