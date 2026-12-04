const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {scanTree, mergeTrees} = require('./trace-session-tree');
const {publicText} = require('./trace-public');

function locator(session, home = os.homedir()) {
  return path.join(home, '.gdli', 'transcript-paths', 'pi', createHash('sha256').update(session).digest('hex') + '.json');
}

function pointer(name) {
  try {
    const value = JSON.parse(fs.readFileSync(name, 'utf8'));
    if (typeof value === 'string' && path.isAbsolute(value) && value.endsWith('.jsonl')) return value;
  } catch {}
}

function capture(env, session, home) {
  const metadata = {model:env.PI_MODEL, reasoning:env.PI_REASONING_LEVEL};
  if (typeof session !== 'string' || !session) return metadata;
  try {
    if (env.GDLI_PI_CALL?.length <= 2048) {
      const [id, call] = JSON.parse(Buffer.from(env.GDLI_PI_CALL, 'base64url').toString());
      if (id === session && typeof call === 'string' && /^[\w|.+:/=-]{1,512}$/.test(call)) metadata.toolCallId = call;
    }
  } catch {}
  const file = env.PI_SESSION_FILE;
  if (metadata.toolCallId && typeof file === 'string' && path.isAbsolute(file) && file.endsWith('.jsonl')) {
    // Custom session paths are machine-local. Keep the single pointer outside
    // the project, and recheck the session header before reading excerpts.
    const dest = locator(session, home);
    if (pointer(dest) !== file) {
      const tmp = dest + '.' + randomUUID();
      try {
        fs.mkdirSync(path.dirname(dest), {recursive:true, mode:0o700});
        fs.writeFileSync(tmp, JSON.stringify(file), {mode:0o600, flag:'wx'});
        fs.renameSync(tmp, dest);
      } catch {} finally { try { fs.rmSync(tmp, {force:true}); } catch {} }
    }
  }
  return metadata;
}

async function readSession(session, wanted, options = {}) {
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(session || '') || !wanted.size) return {matches:new Map(), timeline:[]};
  const file = pointer(locator(session, options.userHome));
  async function scan(file) {
    let verified = false, first = true;
    try {
      return await scanTree(file, wanted, row => {
        if (first || row?.type === 'session') {
          verified = first && row?.type === 'session' && row.id === session;
          first = false;
          return;
        }
        if (!verified || !row?.id) return;
        const m = row.message, node = {id:row.id, parent:row.parentId, at:row.timestamp};
        if (row.type !== 'message' || !m) {
          node.boundary = ['compaction', 'branch_summary'].includes(row.type);
          return node;
        }
        node.role = m.role;
        const blocks = Array.isArray(m.content) ? m.content : [];
        if (m.role === 'assistant') {
          const calls = blocks.filter(b => b?.type === 'toolCall');
          node.calls = calls.filter(b => ['bash','powershell'].includes(b.name)).map(b => b.id);
          node.foreign = calls.length !== node.calls.length;
        } else if (m.role === 'toolResult') {
          node.results = [{id:m.toolCallId, failed:m.isError === true}];
        }
        if (['assistant','user'].includes(m.role)) {
          const texts = typeof m.content === 'string' ? [m.content] : blocks.filter(b => b?.type === 'text').map(b => b.text);
          for (const text of texts) {
            if (typeof text !== 'string') continue;
            node.text = publicText(text, m.role === 'user');
            if (node.text) break;
          }
        }
        return node;
      });
    } catch { return {matches:new Map(), timeline:[]}; }
  }
  const trees = file ? [await scan(file)] : [];
  if (trees[0]?.matches.size === wanted.size) return trees[0];
  const root = options.piSessionsDir || process.env.PI_CODING_AGENT_SESSION_DIR ||
    path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'sessions');
  async function entries(dir) {
    try { return await fs.promises.readdir(dir, {withFileTypes:true}); } catch { return []; }
  }
  async function check(dir, items) {
    for (const item of items) {
      if (!item.isFile() || !item.name.endsWith('_' + session + '.jsonl')) continue;
      const candidate = path.join(dir, item.name);
      if (candidate !== file) trees.push(await scan(candidate));
    }
  }
  const projects = await entries(root);
  await check(root, projects);
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const dir = path.join(root, project.name);
    await check(dir, await entries(dir));
  }
  return mergeTrees(trees);
}

module.exports = {capture, readSession};
