const os = require('node:os');
const path = require('node:path');
const {readOnly} = require('./trace-sqlite');
const {publicText} = require('./trace-public');

const messageID = /^msg_[a-zA-Z0-9_-]{1,100}$/;
const callID = /^[a-zA-Z0-9_.:-]{1,160}$/;
const metadataValue = /^[a-zA-Z0-9_][a-zA-Z0-9._:/@+-]{0,159}$/;

function database(env) {
  const data = path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode');
  return path.resolve(data, env.OPENCODE_DB || 'opencode.db');
}

function capture(env, session) {
  const message = env.GDLI_OPENCODE_MESSAGE, call = env.GDLI_OPENCODE_CALL;
  if (!session || session !== env.GDLI_OPENCODE_SESSION || !messageID.test(message || '')) return {};
  const result = callID.test(call || '') ? {toolCallId: message + ':' + call} : {};
  if (typeof env.GDLI_OPENCODE_MODEL === 'string' && metadataValue.test(env.GDLI_OPENCODE_MODEL)) {
    result.model = env.GDLI_OPENCODE_MODEL;
    if (typeof env.GDLI_OPENCODE_VARIANT === 'string' && metadataValue.test(env.GDLI_OPENCODE_VARIANT)) result.variant = env.GDLI_OPENCODE_VARIANT;
    const reasoning = env.GDLI_OPENCODE_REASONING;
    if (typeof reasoning === 'string' && /^[a-z][a-z0-9 _-]{0,39}$/i.test(reasoning)) result.reasoning = reasoning;
    return result;
  }
  // A missed Step.Started (e.g. after a plugin reload) can still resolve its
  // exact model from the message primary key without scanning chat history.
  const row = readOnly(database(env), db => db.prepare(`
    SELECT json_extract(data, '$.model.id') AS model,
           json_extract(data, '$.model.providerID') AS provider,
           json_extract(data, '$.model.variant') AS variant
      FROM session_message WHERE id = ? AND session_id = ? AND type = 'assistant'
  `).get(message, session));
  if (row && typeof row.model === 'string' && metadataValue.test(row.model)) {
    result.model = typeof row.provider === 'string' && metadataValue.test(row.provider) ? row.provider + '/' + row.model : row.model;
  }
  // A named variant can change encoding or speed instead of reasoning.
  if (typeof row?.variant === 'string' && metadataValue.test(row.variant)) result.variant = row.variant;
  return result;
}

function scan(db, session, wanted) {
  const matches = new Map(), timeline = [];
  const groups = new Map();
  for (const id of wanted) {
    if (typeof id !== 'string') continue;
    const split = id.indexOf(':'), message = id.slice(0, split), call = id.slice(split + 1);
    if (split < 0 || !messageID.test(message) || !callID.test(call)) continue;
    if (!groups.has(message)) groups.set(message, new Set());
    groups.get(message).add(call);
  }
  const getTurn = db.prepare("SELECT seq FROM session_message WHERE session_id=? AND id=? AND type='assistant'");
  // Only select public parts. Tool arguments, tool output and model reasoning
  // stay inside the database even when the user explicitly requests excerpts.
  const parts = db.prepare(`SELECT type, call_id, ordinal,
      CASE WHEN type='text' THEN substr(json_extract(data,'$.text'),1,2048) END AS text,
      CASE WHEN type='tool' THEN json_extract(data,'$.state.status') END AS status
    FROM session_part WHERE session_id=? AND message_id=? AND type IN ('text','tool') ORDER BY ordinal`);
  const previous = db.prepare(`SELECT type,seq, CASE WHEN type='user' THEN substr(json_extract(data,'$.text'),1,2048) END AS text
    FROM session_message WHERE session_id=? AND seq<? AND type IN ('user','compaction','synthetic','shell')
    ORDER BY seq DESC LIMIT 1`);
  const next = db.prepare('SELECT id,type,seq FROM session_message WHERE session_id=? AND seq>? ORDER BY seq LIMIT 1');
  for (const [message, calls] of groups) {
    const turn = getTurn.get(session, message);
    if (!turn) continue;
    const rows = parts.all(session, message);
    const prompt = previous.get(session, turn.seq);
    const request = note('request', prompt?.text, prompt?.seq);
    // Parallel tools in an assistant message share the prompt. Only attach
    // before/after agent text when the turn has one unambiguous action.
    const tools = rows.filter(row => row.type === 'tool');
    const solitary = tools.length === 1;
    const seen = new Set(), repeated = new Set();
    for (const row of tools) {
      if (seen.has(row.call_id)) repeated.add(row.call_id);
      seen.add(row.call_id);
    }
    for (const action of tools) {
      if (!calls.has(action.call_id) || repeated.has(action.call_id)) continue;
      const id = message + ':' + action.call_id;
      const status = action.status === 'error' ? 'Tool failed' : action.status === 'completed' ? 'Tool returned a result' : 'Tool called';
      const match = {id, tool: {kind:'tool', text:status, line:turn.seq + 1, locator:locator(turn.seq, action.ordinal)}};
      if (request) match.request = request;
      if (solitary) {
        const before = rows.filter(row => row.type === 'text' && row.ordinal < action.ordinal).at(-1);
        const after = rows.find(row => row.type === 'text' && row.ordinal > action.ordinal);
        match.commentary = note('commentary', before?.text, turn.seq, before?.ordinal);
        match.response = note('response', after?.text, turn.seq, after?.ordinal);
        if (!match.response) {
          const adjacent = next.get(session, turn.seq);
          if (adjacent?.type === 'assistant') {
            const first = parts.all(session, adjacent.id)[0];
            if (first?.type === 'text') match.response = note('response', first.text, adjacent.seq, first.ordinal);
          }
        }
        if (match.commentary) timeline.push({...match.commentary, toolCallId:id, position:'before'});
        if (match.response) timeline.push({...match.response, toolCallId:id, position:'after'});
      }
      matches.set(id, match);
    }
  }
  return {matches, timeline};
}

function locator(seq, ordinal) {
  return 'message ' + (seq + 1) + (ordinal == null ? '' : ', part ' + (ordinal + 1));
}

function note(kind, value, seq, ordinal) {
  const text = publicText(value, kind === 'request');
  // OpenCode stores a sequence number for each message instead of JSONL lines.
  if (text) return {kind, text, line:seq + 1, locator:locator(seq, ordinal)};
}

async function readSession(session, wanted, {env = process.env} = {}) {
  const file = database(env);
  const result = readOnly(file, db => scan(db, session, wanted));
  return result ? {...result, archive:{file, kind:'opencode', session}} : {matches:new Map(), timeline:[]};
}

function exportSession(file, session) {
  return readOnly(file, db => {
    const bytes = db.prepare(`SELECT
      (SELECT total(length(CAST(data AS BLOB)) + 512) FROM session_message WHERE session_id=?) +
      (SELECT total(length(CAST(data AS BLOB)) + 512) FROM session_part WHERE session_id=?) AS total`).get(session, session).total;
    if (bytes > 16 * 1024 * 1024) return {tooLarge:true};
    const messages = db.prepare('SELECT * FROM session_message WHERE session_id=? ORDER BY seq').all(session);
    if (!messages.length) return;
    const parts = db.prepare('SELECT * FROM session_part WHERE session_id=? ORDER BY message_id, ordinal').all(session);
    return {data:JSON.stringify({session, messages, parts}, null, 2)};
  });
}

module.exports = {capture, readSession, exportSession};
