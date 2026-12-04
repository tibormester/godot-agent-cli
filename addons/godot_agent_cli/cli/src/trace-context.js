// Read local, public Codex conversation evidence only when the report requests it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ROLLOUT = /^rollout-.+-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i;
const CALL = new Set(['function_call', 'custom_tool_call']);
const OUTPUT = new Set(['function_call_output', 'custom_tool_call_output']);
const PHASES = new Set(['commentary', 'partial_answer', 'final_answer', 'final']);

function shortened(text, max) {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '…';
}

function publicText(content, user) {
  const parts = typeof content === 'string' ? [content] :
    (Array.isArray(content) ? content : []).filter(c => ['input_text', 'output_text', 'text', 'Text'].includes(c?.type)).map(c => c.text);
  for (let text of parts) {
    if (typeof text !== 'string' || !text.trim()) continue;
    // IDE context and runtime instructions are sometimes serialized as user messages.
    if (user && /^# (?:Context from my IDE setup|Files mentioned by the user):/i.test(text.trim())) {
      text = text.split(/#{1,3} My request for Codex:\s*/i)[1] || '';
    }
    if (!text.trim() || /<\/?(?:environment_context|user_instructions|instructions|permissions|collaboration_mode|skills(?:_instructions)?|system|developer|subagent|turn_aborted|app-context|agent_notification|image|user_query|context_summary)\b/i.test(text) ||
        /^\s*# (?:AGENTS\.md instructions|Files mentioned by the user)/i.test(text)) continue;
    if (user && /^\s*(?:<[\w:-]+[\s>]|Message Type: (?:MESSAGE|NEW_TASK)|You are now a newly spawned child agent)/i.test(text)) continue;
    const cleaned = text.replace(/(?:\bBearer\s+|\bsk-(?:proj-)?)[\w.+\/-]{10,}/gi, '[redacted]')
      .replace(/\b((?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
      .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleaned) return shortened(cleaned, 320);
  }
  return '';
}

// Walk only the date buckets and the archive. Never open an unrelated session.
async function rolloutFiles(home, wanted) {
  const found = new Map();
  async function visit(dir, depth) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch (err) { if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) return; throw err; }
    for (const entry of entries) {
      if (found.size === wanted.size) break;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3 && (depth === 0 ? /^\d{4}$/ : /^\d\d$/).test(entry.name)) {
        await visit(file, depth + 1);
      } else if (entry.isFile()) {
        const id = ROLLOUT.exec(entry.name)?.[1].toLowerCase();
        if (wanted.has(id) && !found.has(id)) found.set(id, file);
      }
    }
  }
  await visit(path.join(home, 'sessions'), 0);
  if (found.size < wanted.size) await visit(path.join(home, 'archived_sessions'), 0);
  return found;
}

// Notes can belong between two calls. Each action keeps the adjacent lists by reference.
// Concurrent tools and shells inside one Desktop exec wrapper share the outer boundary.
function timelineScanner(wanted) {
  const scopes = new Map(), open = new Map();
  let scope, notes = [], previous;
  function reset() { open.clear(); scope = undefined; notes = []; previous = undefined; }
  function observe(id) {
    if (wanted.has(id)) { scope.ids.add(id); scopes.set(id, scope); }
    else scope.foreign = true;
  }
  function begin(id, kind) {
    if (!open.size) {
      scope = {before: notes, after: [], ids: new Set()};
      notes = [];
      previous = undefined;
    } else if (kind === 'wrapper' || [...open.values()].includes('wrapper')) {
      // Overlapping outer wrappers do not identify the parent of each nested shell.
      scope.foreign = true;
    }
    open.set(id, kind);
    if (kind !== 'wrapper' || wanted.has(id)) observe(id);
  }
  function finish(id) {
    if (!open.delete(id) || open.size) return;
    notes = scope.after;
    previous = undefined;
  }
  function shell(id, complete) {
    if (!open.has(id)) {
      if ([...open.values()].includes('wrapper')) { observe(id); return; }
      begin(id, 'shell');
    }
    if (complete && open.get(id) === 'shell') finish(id);
  }
  function note(kind, text, at, line, id, format) {
    if (open.size || !text) return;
    // Desktop emits both a completed item and a response record for a public message.
    if (previous?.kind === kind && (id && id === previous.id ||
        (!id || !previous.id) && previous.format !== format && previous.text === text)) return;
    notes.push({kind, text, at, line});
    previous = {id, format, kind, text};
  }
  function foreign(id, started) {
    if (open.has(id) && open.get(id) === 'foreign') { if (!started) finish(id); }
    else if (open.size) scope.foreign = true;
    else if (started && id) begin(id, 'foreign');
    else reset();
  }
  return {scopes, reset, begin, finish, shell, note, foreign};
}

function timelineRows(ids, scopes) {
  const groups = new Map(), byLine = new Map();
  for (const id of ids) {
    const group = scopes?.get(id);
    if (!group || group.foreign) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(id);
  }
  for (const [group, members] of groups) {
    if (members.length !== group.ids.size) continue;
    for (const position of ['before', 'after']) {
      const toolCallId = position === 'before' ? members[0] : members.at(-1);
      for (const note of group[position]) {
        if (position === 'before' && byLine.has(note.line)) continue;
        const kind = note.kind === 'commentary' && position === 'after' ? 'response' : note.kind;
        byLine.set(note.line, {...note, kind, toolCallId, position});
      }
    }
  }
  return [...byLine.values()].sort((a, b) => a.line - b.line);
}

async function scan(file, thread, wanted) {
  const matches = new Map();
  const timeline = timelineScanner(wanted);
  let turn, request, commentary, verified = false, borrowed = false;
  const awaitingResponse = new Set();
  function boundary() { request = undefined; commentary = undefined; awaitingResponse.clear(); timeline.reset(); }
  function match(id, text, at, line, complete) {
    if (!wanted.has(id)) return;
    if (!matches.has(id)) matches.set(id, {id, request, commentary});
    const m = matches.get(id);
    // A generic function_call_output can follow a shell completion with an exact exit code.
    if (!m.tool || !m.tool.text.startsWith('Shell') || text.startsWith('Shell')) m.tool = {kind: 'tool', text, at, line};
    if (complete) awaitingResponse.add(m);
  }
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const records = readline.createInterface({input: stream, crlfDelay: Infinity});
  let line = 0;
  try {
    for await (const raw of records) {
      line++;
      let row;
      try { row = JSON.parse(raw); } catch { continue; } // A live file may end mid-write.
      const p = row?.payload;
      if (!p || typeof p !== 'object') continue;
      if (!verified) {
        if (row.type !== 'session_meta') continue;
        // Forks include the parent's metadata later in the same file.
        if (String(p.id ?? p.session_id).toLowerCase() !== thread) break;
        verified = true;
        continue;
      }
      if (row.type === 'session_meta' || row.type === 'compacted') {
        if (row.type === 'session_meta') borrowed = String(p.id ?? p.session_id).toLowerCase() !== thread;
        boundary();
        continue;
      }
      if (borrowed && p.thread_id === thread) borrowed = false;
      if (borrowed) continue;
      if (p.thread_id && p.thread_id !== thread) continue;
      if ((p.channel != null && !PHASES.has(p.channel)) ||
          (p.item?.channel != null && !PHASES.has(p.item.channel))) continue;
      const t = p.type;
      const itemRecord = row.type === 'event_msg' && ['item_started', 'item_completed'].includes(t) ? p.item : null;
      if (['ContextCompaction', 'contextCompaction'].includes(itemRecord?.type) ||
          (row.type === 'event_msg' && t === 'context_compacted')) {
        boundary();
        continue;
      }
      if (row.type === 'turn_context' || (row.type === 'event_msg' && t === 'task_started')) {
        if (turn !== p.turn_id || t === 'task_started') boundary();
        turn = p.turn_id;
        continue;
      }
      if (row.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(t) && (!turn || !p.turn_id || turn === p.turn_id)) {
        boundary();
        turn = undefined;
        continue;
      }
      // A source line is stable in the original JSONL, even with omitted/nonpublic items.
      const at = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? row.timestamp : undefined;
      const item = row.type === 'event_msg' && t === 'item_completed' ? p.item : null;
      const startedShell = row.type === 'event_msg' && t === 'item_started' && p.item?.type === 'CommandExecution' && p.item;
      if (row.type === 'response_item' && CALL.has(t)) {
        awaitingResponse.clear(); // Another action intervened before the next public message.
        timeline.begin(p.call_id, t === 'custom_tool_call' && ['exec', 'functions.exec'].includes(p.name) ? 'wrapper' : 'call');
        match(p.call_id, 'Tool called', at, line, false);
      } else if (row.type === 'response_item' && OUTPUT.has(t)) {
        timeline.finish(p.call_id);
        if (matches.has(p.call_id)) match(p.call_id, 'Tool returned a result', at, line, true);
      } else if (startedShell || item?.type === 'CommandExecution' || (row.type === 'event_msg' && ['exec_command_begin', 'exec_command_end'].includes(t))) {
        const command = startedShell || item || p;
        const complete = !startedShell && t !== 'exec_command_begin';
        const exit = command.exit_code;
        const text = Number.isInteger(exit) ? 'Shell exited with code ' + exit :
          command.status === 'failed' ? 'Shell execution failed' : complete ? 'Shell execution ended' : 'Shell started';
        const id = startedShell || item ? command.id : p.call_id;
        if (!wanted.has(id)) awaitingResponse.clear();
        timeline.shell(id, complete);
        match(id, text, at, line, complete);
      } else if ((row.type === 'response_item' && t === 'reasoning') || ['Reasoning', 'reasoning'].includes(item?.type)) {
        // Only the explicit public summaries provided by the Responses or app-server protocol.
        const parts = item ? item.summary : p.summary;
        if (Array.isArray(parts)) {
          const strings = item ? parts : parts.filter(part => part?.type === 'summary_text').map(part => part.text);
          const text = publicText(strings.filter(s => typeof s === 'string').join(' '), false);
          timeline.note('reasoning_summary', text, at, line, (item || p).id, row.type);
        }
      } else if ((itemRecord && !['UserMessage', 'AgentMessage', 'Reasoning', 'reasoning'].includes(itemRecord.type)) ||
                 (row.type === 'response_item' && /_call(?:_output)?$/.test(t))) {
        // An unrelated/unknown tool is an action boundary even when its own response item is missing.
        awaitingResponse.clear();
        timeline.foreign(itemRecord?.id || p.call_id, t === 'item_started');
      } else {
        let role, content;
        if ((p.recipient && p.recipient !== 'all') || (item?.recipient && item.recipient !== 'all')) continue;
        if (row.type === 'response_item' && t === 'message') {
          if (p.role === 'assistant' && !(PHASES.has(p.phase) || p.phase == null)) continue;
          role = p.role; content = p.content;
        } else if (row.type === 'event_msg' && ['user_message', 'agent_message'].includes(t)) {
          if (t === 'agent_message' && p.phase != null && !PHASES.has(p.phase)) continue;
          role = t === 'user_message' ? 'user' : 'assistant'; content = p.message;
        } else if (item?.type === 'UserMessage' || (item?.type === 'AgentMessage' && (PHASES.has(item.phase) || item.phase == null))) {
          role = item.type === 'UserMessage' ? 'user' : 'assistant'; content = item.content;
        }
        if (!['user', 'assistant'].includes(role)) continue;
        const text = publicText(content, role === 'user');
        if (!text) continue;
        if (role === 'user') {
          boundary();
          request = {kind: 'request', text, at, line};
        } else {
          timeline.note('commentary', text, at, line, (item || p).id, row.type);
          for (const m of awaitingResponse) m.response = {kind: 'response', text, at, line};
          awaitingResponse.clear();
          commentary = {kind: 'commentary', text, at, line};
        }
      }
    }
  } finally { records.close(); stream.destroy(); }
  return {matches, scopes: timeline.scopes};
}

function context(ids, scanResult, reason, unattributed) {
  const found = ids.map(id => scanResult?.matches.get(id)).filter(Boolean);
  function withTimeline(value) {
    return Object.defineProperty(value, 'timeline', {value: timelineRows(ids, scanResult?.scopes)});
  }
  if (!found.length) return withTimeline({status: 'unavailable', matched: 0, calls: ids.length,
    summary: 'No linked Codex context', reason: reason || 'No matching tool call in this transcript', evidence: []});
  const sample = new Set([found[0], found.find(m => m.tool.text.includes('failed') || /code [1-9-]/.test(m.tool.text)), found.at(-1)]);
  const evidence = [], seen = new Set();
  for (const m of found) {
    if (!sample.has(m)) continue;
    for (const row of [m.request, m.commentary, m.tool, m.response].filter(Boolean)) {
      const key = row.kind + '/' + row.line;
      if (!seen.has(key)) evidence.push({...row, toolCallId: m.id});
      seen.add(key);
    }
  }
  const partial = found.length < ids.length || unattributed;
  const basis = found[0].commentary || found[0].request;
  const summary = basis ? (basis.kind === 'request' ? 'User request · ' : 'Earlier agent update · ') + shortened(basis.text, 160) :
    'Codex · ' + found[0].tool.text;
  return withTimeline({status: partial ? 'partial' : 'matched', matched: found.length, calls: ids.length, summary, evidence,
    ...(partial ? {reason: 'Some calls lack a matching transcript entry'} : {})});
}

async function attachCodexContext(bursts, events, {codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')} = {}) {
  const byId = new Map(events.map(e => [e.id, e]));
  const threads = new Map();
  for (const b of bursts) {
    const thread = b.threadId?.toLowerCase();
    const shells = b.eventIds.map(id => byId.get(id)?.toolCallId);
    const ids = [...new Set(shells.filter(Boolean))];
    if (!UUID.test(thread || '') || !ids.length) {
      b.context = context(ids, null, !UUID.test(thread || '') ? 'No Codex thread ID' : 'No recorded tool call ID');
      continue;
    }
    if (!threads.has(thread)) threads.set(thread, {wanted: new Set(), bursts: []});
    const group = threads.get(thread);
    for (const id of ids) group.wanted.add(id);
    group.bursts.push({b, ids, unattributed: shells.some(id => !id)});
  }
  if (!threads.size) return;
  const files = await rolloutFiles(codexHome, threads);
  for (const [thread, group] of threads) {
    let matches, reason = 'Local Codex transcript unavailable';
    if (files.has(thread)) {
      try { matches = await scan(files.get(thread), thread, group.wanted); reason = undefined; }
      catch (err) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) throw err; }
    }
    for (const {b, ids, unattributed} of group.bursts) b.context = context(ids, matches, reason, unattributed);
  }
}

module.exports = { attachCodexContext };
