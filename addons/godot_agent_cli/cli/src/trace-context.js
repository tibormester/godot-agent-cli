// Read public conversation evidence only when a report explicitly requests it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { labelFor, adapters } = require('./trace-harness');

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ROLLOUT = /^rollout-.+-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i;
const CALL = new Set(['function_call', 'custom_tool_call']);
const OUTPUT = new Set(['function_call_output', 'custom_tool_call_output']);
const PHASES = new Set(['commentary', 'partial_answer', 'final_answer', 'final']);

const {shortened, publicText} = require('./trace-public');

// Walk only the date buckets and the archive. Never open an unrelated session.
async function rolloutFiles(home, wanted) {
  const found = new Map();
  // The current Codex state store indexes rollout paths by thread ID. A moved
  // or archived transcript can still be found by its filename below.
  require('./trace-sqlite').readOnly(path.join(home, 'state_5.sqlite'), db => {
    const locate = db.prepare('SELECT rollout_path FROM threads WHERE id = ?');
    for (const id of wanted) {
      const file = locate.get(id)?.rollout_path;
      if (typeof file === 'string' && path.isAbsolute(file) && ROLLOUT.exec(path.basename(file))?.[1].toLowerCase() === id &&
          fs.statSync(file, {throwIfNoEntry: false})?.isFile()) found.set(id, file);
    }
  });
  if (found.size === wanted.size) return found;
  async function visit(dir, depth) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { return; }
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

async function scan(file, thread, wanted, includeConversation = false) {
  const conversation = [];
  let lastMessage;
  const messageIds = new Set();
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
        if (includeConversation) {
          const fullText = publicText(content, role === 'user', Infinity, true);
          if (role === 'assistant' && /^::browser-complete\{[^\r\n]*\}$/.test(fullText)) continue;
          const messageId = (item || p).id;
          const key = messageId && role + '/' + messageId;
          const format = row.type + '/' + (item?.type || t);
          const delta = lastMessage && Math.abs(Date.parse(at) - Date.parse(lastMessage.at));
          // Desktop response records and completed UI items use different IDs
          // for the same public message. Match adjacent representations within
          // the same turn, while retaining repeated requests in later turns.
          const duplicate = key && messageIds.has(key) || lastMessage && lastMessage.role === role &&
            lastMessage.text === fullText && lastMessage.format !== format &&
            (messageId && messageId === lastMessage.id || lastMessage.turnId === turn && delta <= 2_000);
          if (fullText && !duplicate) {
            conversation.push({kind: role === 'user' ? 'request' : 'commentary', text:fullText, at, line, turnId:turn});
            lastMessage = {role, text:fullText, format, id:messageId, at, turnId:turn};
          }
          if (key) messageIds.add(key);
        }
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
  return {matches, conversation, verified, scopes: timeline.scopes, archive:{file, kind:'jsonl'}};
}

function context(ids, scanResult, reason, unattributed, harness) {
  const label = labelFor(harness);
  const found = ids.map(id => scanResult?.matches.get(id)).filter(Boolean);
  function withTimeline(value) {
    value.harness = harness;
    const wanted = new Set(ids);
    let timeline;
    if (scanResult?.timeline) {
      const seenLocators = new Set();
      timeline = scanResult.timeline.filter(note => {
        if (!wanted.has(note.toolCallId) || (note.locator && seenLocators.has(note.locator))) return false;
        if (note.locator) seenLocators.add(note.locator);
        return true;
      });
    } else timeline = timelineRows(ids, scanResult?.scopes);
    const archives = new Map();
    for (const match of found) {
      const archive = match.archive || scanResult?.archive;
      if (archive) archives.set(archive.file, archive);
    }
    return Object.defineProperties(value, {timeline:{value:timeline}, archives:{value:[...archives.values()]}});
  }
  if (!found.length) return withTimeline({status: 'unavailable', matched: 0, calls: ids.length,
    summary: harness === 'human' ? 'No agent transcript' : 'No linked ' + label + ' context',
    reason: reason || 'No matching tool call in this transcript', evidence: []});
  const sample = new Set([found[0], found.find(m => m.tool.text.includes('failed') || /code [1-9-]/.test(m.tool.text)), found.at(-1)]);
  const evidence = [], seen = new Set();
  for (const m of found) {
    if (!sample.has(m)) continue;
    for (const row of [m.request, m.commentary, m.tool, m.response].filter(Boolean)) {
      const key = row.kind + '/' + row.line + (row.kind === 'tool' ? '/' + m.id : '');
      if (!seen.has(key)) evidence.push({...row, toolCallId: m.id});
      seen.add(key);
    }
  }
  const partial = found.length < ids.length || unattributed;
  const basis = found[0].commentary || found[0].request;
  const summary = basis ? (basis.kind === 'request' ? 'User request · ' : 'Earlier agent update · ') + shortened(basis.text, 160) :
    label + ' · ' + found[0].tool.text;
  return withTimeline({status: partial ? 'partial' : 'matched', matched: found.length, calls: ids.length, summary, evidence,
    ...(partial ? {reason: 'Some calls lack a matching transcript entry'} : {})});
}

async function attachContext(bursts, events, options = {}) {
  const codexHome = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const byId = new Map(events.map(e => [e.id, e]));
  const threads = new Map();
  for (const b of bursts) {
    const harness = b.harness || 'codex';
    const thread = typeof b.threadId === 'string' ? b.threadId : '';
    const nativeId = harness === 'codex' ? thread.toLowerCase() :
      thread.startsWith(harness + ':') ? thread.slice(harness.length + 1) : '';
    const shells = b.events ? b.events.map(e => e.toolCallId) : b.eventIds.map(id => byId.get(id)?.toolCallId);
    const ids = [...new Set(shells.filter(Boolean))];
    const validSession = harness === 'codex' ? UUID.test(nativeId) : /^[a-zA-Z0-9_.:-]{1,160}$/.test(nativeId);
    if (!Object.hasOwn(adapters, harness) || !validSession || !ids.length) {
      const reason = harness === 'human' ? 'Using the GDLI playtest session' :
        !validSession ? 'No ' + labelFor(harness) + ' thread ID' : 'No recorded tool call ID';
      b.context = context(ids, null, reason, false, harness);
      continue;
    }
    if (!threads.has(thread)) threads.set(thread, {wanted: new Set(), bursts: [], harness, nativeId});
    const group = threads.get(thread);
    for (const id of ids) group.wanted.add(id);
    group.bursts.push({b, ids, unattributed: shells.some(id => !id)});
  }
  if (!threads.size) return;
  const codexIds = new Set([...threads.values()].filter(g => g.harness === 'codex').map(g => g.nativeId));
  const files = codexIds.size ? await rolloutFiles(codexHome, codexIds) : new Map();
  for (const group of threads.values()) {
    const {harness, nativeId, wanted} = group;
    let result;
    try {
      if (harness !== 'codex') result = await adapters[harness]().readSession(nativeId, wanted, options);
      else if (files.has(nativeId)) result = await scan(files.get(nativeId), nativeId, wanted);
    } catch { /* Removed or unreadable sessions do not prevent reviewing a burst. */ }
    for (const {b, ids, unattributed} of group.bursts) {
      const reason = result ? undefined : 'Local ' + labelFor(harness) + ' transcript unavailable';
      b.context = context(ids, result, reason, unattributed, harness);
    }
  }
}

async function readConversation(threadId, options = {}) {
  if (!UUID.test(threadId || '')) return {status:'unavailable', messages:[]};
  const home = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const id = threadId.toLowerCase();
  const file = (await rolloutFiles(home, new Set([id]))).get(id);
  if (!file) return {status:'unavailable', messages:[]};
  try {
    const result = await scan(file, id, new Set(), true);
    return result.verified ? {status:'available', messages:result.conversation, archives:[result.archive]} : {status:'unavailable', messages:[]};
  } catch { return {status:'unavailable', messages:[]}; }
}

module.exports = { attachContext, attachCodexContext: attachContext, readConversation };
