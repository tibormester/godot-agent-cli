// A conversation owns many bursts. Idle gaps, playtest names and trace sources
// affect command grouping, never the identity of the parent chat.
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {labelFor} = require('./trace-harness');
const {readOnly} = require('./trace-sqlite');
const {readConversation} = require('./trace-context');
const {readConversation: readClaudeConversation} = require('./trace-claude');
const {publicText} = require('./trace-public');

function sessionId(burst) {
  if (!burst.threadId) return undefined;
  const harness = burst.harness || burst.header?.harness || 'codex';
  return 'S-' + createHash('sha256').update(JSON.stringify([harness, burst.threadId])).digest('hex').slice(0, 24);
}

function groupSessions(bursts) {
  const grouped = new Map();
  for (const burst of bursts) {
    // Missing chat identity must never join unrelated terminal playtests.
    const id = sessionId(burst) || 'playtest-' + burst.id;
    if (!grouped.has(id)) {
      const harness = burst.harness || burst.header?.harness || 'codex';
      grouped.set(id, {id, harness, threadId:burst.threadId,
        title:burst.threadId ? labelFor(harness) + ' chat · ' + burst.threadId : 'GDLI playtest · ' + burst.alias,
        at:burst.at, through:burst.at, count:0, errors:0, bursts:[]});
    }
    const session = grouped.get(id);
    session.at = session.at < burst.at ? session.at : burst.at;
    const through = new Date(Date.parse(burst.at) + burst.durationMs).toISOString();
    if (through > session.through) session.through = through;
    session.count += burst.count;
    session.errors += burst.outcomes.error || 0;
    session.bursts.push(burst);
  }
  return [...grouped.values()].sort((a, b) => b.through.localeCompare(a.through) || a.id.localeCompare(b.id));
}

function attachTitles(sessions, options = {}) {
  const wanted = new Map(sessions.filter(s => s.harness === 'codex' && s.threadId).map(s => [s.threadId, s]));
  if (!wanted.size) return sessions;
  const home = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  readOnly(path.join(home, 'state_5.sqlite'), db => {
    const query = db.prepare('SELECT title FROM threads WHERE id = ?');
    for (const session of sessions) {
      if (session.harness !== 'codex' || !session.threadId) continue;
      const title = query.get(session.threadId)?.title;
      if (typeof title === 'string' && title.trim()) {
        session.title = publicText(title, false, 200) || session.title;
      }
    }
  });
  // The desktop's chat names live in its append-only session index. The state
  // database title can still be the entire first prompt, so prefer this name.
  const names = new Map();
  try {
    for (const line of fs.readFileSync(path.join(home, 'session_index.jsonl'), 'utf8').split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!wanted.has(row.id) || typeof row.thread_name !== 'string' || !row.thread_name.trim()) continue;
      const previous = names.get(row.id);
      const updated = Date.parse(row.updated_at);
      if (!previous || !Number.isFinite(previous.updated) || !Number.isFinite(updated) || updated >= previous.updated) {
        names.set(row.id, {title:row.thread_name, updated});
      }
    }
  } catch { /* Missing title indexes leave database titles or stable chat IDs. */ }
  for (const [id, name] of names) {
    wanted.get(id).title = publicText(name.title, false, 200) || wanted.get(id).title;
  }
  return sessions;
}

async function sessionTimeline(session, options = {}) {
  const thread = session.threadId || '';
  const conversation = session.harness === 'codex' && thread ? await readConversation(thread, options) :
    session.harness === 'claude' && thread.startsWith('claude:') ?
      await readClaudeConversation(thread.slice('claude:'.length), options) : {status:'unavailable', messages:[]};
  const timeline = conversation.messages.map(message => ({...message, type:'message'}));
  for (const burst of session.bursts) timeline.push({type:'burst', at:burst.at, burst});
  timeline.sort((a, b) => {
    const aTime = Date.parse(a.at), bTime = Date.parse(b.at);
    if (Number.isFinite(aTime) && Number.isFinite(bTime)) return aTime - bTime || (a.line ?? Infinity) - (b.line ?? Infinity);
    if (Number.isFinite(aTime) !== Number.isFinite(bTime)) return Number.isFinite(aTime) ? -1 : 1;
    return (a.line ?? Infinity) - (b.line ?? Infinity);
  });
  return {timeline, contextStatus:conversation.status, archives:conversation.archives || []};
}

// Group before pagination so a stretch of conversation can always collapse as one.
function groupTimeline(timeline) {
  const groups = [];
  for (const item of timeline) {
    if (item.type === 'burst') { groups.push(item); continue; }
    let group = groups.at(-1);
    if (group?.type !== 'conversation') {
      group = {type:'conversation', at:item.at, messages:[]};
      groups.push(group);
    }
    group.messages.push(item);
  }
  return groups;
}

module.exports = {sessionId, groupSessions, attachTitles, sessionTimeline, groupTimeline};
