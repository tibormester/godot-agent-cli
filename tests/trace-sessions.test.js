const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {prepareBursts} = require('../addons/godot_agent_cli/cli/src/trace-report');
const {sessionId, groupSessions, attachTitles, sessionTimeline, groupTimeline} = require('../addons/godot_agent_cli/cli/src/trace-sessions');
const {readConversation, attachContext} = require('../addons/godot_agent_cli/cli/src/trace-context');
const {createQueries} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-query');
const ui = require('../addons/godot_agent_cli/cli/src/trace-dashboard-ui');

const thread = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const at = new Date(Date.now() - 600_000).toISOString();
const later = ms => new Date(Date.parse(at) + ms).toISOString();
const event = (ms, extra = {}) => ({id:randomUUID(), at:later(ms), durationMs:5, source:'development',
  harness:'codex', threadId:thread, gdliSession:'default', verb:'inspect', target:'game', outcome:'ok', ...extra});
const bursts = events => prepareBursts(events, {source:'all'}).bursts;

function temp(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-chat-test-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  return home;
}
function transcript(home, rows, id = thread) {
  const folder = path.join(home, 'sessions', at.slice(0, 4), at.slice(5, 7), at.slice(8, 10));
  fs.mkdirSync(folder, {recursive:true});
  const file = path.join(folder, `rollout-${at.slice(0, 10)}-${id}.jsonl`);
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
const row = (ms, type, payload) => ({timestamp:later(ms), type, payload});
const meta = id => row(0, 'session_meta', {id});
const message = (ms, role, text, extra = {}) => row(ms, 'response_item', {type:'message', role,
  content:[{type:role === 'user' ? 'input_text' : 'output_text', text}], ...extra});

function storeEvents(root, events) {
  fs.writeFileSync(path.join(root, 'project.godot'), '[application]\nconfig/name="Trace tests"\n');
  for (const e of events) {
    const dir = path.join(root, '.gdli/traces/events', e.at.slice(0, 10), e.source, e.at.slice(11, 13));
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, e.id + '.json'), JSON.stringify(e));
  }
}

test('one chat contains bursts split by idle gaps, overlapping shells, source and playtest', () => {
  const events = [event(0), event(120_000), event(140_000, {source:'test', gdliSession:'npm-suite'}),
    event(150_000, {gdliSession:'another-game'}), event(160_000, {threadId:other})];
  const original = bursts(events);
  assert.ok(original.length >= 5);
  const sessions = groupSessions(original);
  assert.equal(sessions.length, 2);
  const first = sessions.find(s => s.threadId === thread);
  assert.equal(first.count, 4);
  assert.equal(first.bursts.length, 4);
  assert.deepEqual(first.bursts.map(b => b.id).sort(), original.filter(b => b.threadId === thread).map(b => b.id).sort());
  assert.equal(sessionId(first.bursts[0]), sessionId(first.bursts.at(-1)));
});

test('missing chat identity and different harnesses do not merge unrelated playtests', () => {
  const values = bursts([event(0, {threadId:undefined}), event(120_000, {threadId:undefined}),
    event(240_000), event(250_000, {harness:'claude'})]);
  // Anonymous playtests may already be grouped by GDLI; do not invent a shared chat.
  const sessions = groupSessions(values);
  assert.equal(sessions.length, values.length);
  assert.equal(new Set(sessions.map(s => s.id)).size, values.length);
});

test('conversation includes unlinked public context between bursts, preserves paragraphs and redacts secrets', async t => {
  const home = temp(t);
  const long = 'First paragraph.\n\n' + 'context '.repeat(70) + 'tail marker';
  transcript(home, [meta(thread), message(1, 'user', long),
    row(2, 'response_item', {type:'function_call', name:'unrelated', call_id:'not-a-gdli-call'}),
    message(3, 'assistant', 'Public context while another tool is open.', {phase:'commentary'}),
    row(4, 'response_item', {type:'function_call_output', call_id:'not-a-gdli-call', output:'exit code zero'}),
    row(5, 'response_item', {type:'reasoning', content:'PRIVATE REASONING'}),
    message(6, 'assistant', 'PRIVATE ANALYSIS', {channel:'analysis'}),
    message(7, 'system', 'SYSTEM INSTRUCTIONS'),
    message(8, 'user', '<environment_context>PRIVATE ENVIRONMENT</environment_context>'),
    message(9, 'assistant', 'Finished. secret: abcdefghijkl', {phase:'final'}),
    row(10, 'event_msg', {type:'agent_message', message:'Finished. secret: abcdefghijkl', phase:'final'}),
    message(20, 'user', 'Follow-up after the burst.'),
    message(21, 'assistant', '::browser-complete{title="Checked the page"}', {phase:'commentary'})]);
  const context = await readConversation(thread, {codexHome:home});
  assert.equal(context.status, 'available');
  assert.equal(context.messages.length, 4);
  assert.equal(context.messages[0].text, long);
  const text = context.messages.map(m => m.text).join('\n');
  assert.match(text, /tail marker/);
  assert.match(text, /Public context/);
  assert.match(text, /\[redacted\]/);
  assert.doesNotMatch(text, /PRIVATE|SYSTEM INSTRUCTIONS|exit code zero|abcdefghijkl/);
  const session = groupSessions(bursts([event(2), event(120_000)]))[0];
  const history = await sessionTimeline(session, {codexHome:home});
  assert.equal(history.timeline.filter(i => i.type === 'burst').length, 2);
  assert.equal(history.timeline.filter(i => i.type === 'message').length, 4);
});

test('parent transcripts, foreign threads and mismatched metadata cannot supply chat context', async t => {
  const home = temp(t);
  transcript(home, [meta(thread), message(1, 'user', 'Own request'), meta(other),
    message(2, 'user', 'PARENT PRIVATE'), message(3, 'user', 'FOREIGN PRIVATE', {thread_id:other}),
    message(4, 'assistant', 'Own reply', {thread_id:thread, phase:'final'})]);
  const context = await readConversation(thread, {codexHome:home});
  assert.deepEqual(context.messages.map(m => m.text), ['Own request', 'Own reply']);
  transcript(home, [meta(other), message(1, 'user', 'Wrong transcript')]);
  assert.equal((await readConversation(thread, {codexHome:home})).status, 'unavailable');
});

test('Codex chat titles come from the local title index, and missing metadata has a stable fallback', t => {
  const home = temp(t);
  let DatabaseSync;
  try { ({DatabaseSync} = require('node:sqlite')); } catch { t.skip('Node SQLite is optional'); return; }
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO threads VALUES (?, ?)').run(thread, 'Speed up the test suite');
  db.close();
  const sessions = attachTitles(groupSessions(bursts([event(0), event(120_000, {threadId:other})])), {codexHome:home});
  assert.equal(sessions.find(s => s.threadId === thread).title, 'Speed up the test suite');
  fs.writeFileSync(path.join(home, 'session_index.jsonl'), [
    JSON.stringify({id:thread, thread_name:'Renamed chat', updated_at:'2026-12-05T10:00:00Z'}),
    '{unfinished line',
    JSON.stringify({id:thread, thread_name:'Older title', updated_at:'2026-12-04T10:00:00Z'}),
  ].join('\n'));
  assert.equal(attachTitles(sessions, {codexHome:home}).find(s => s.threadId === thread).title, 'Renamed chat');
  assert.match(sessions.find(s => s.threadId === other).title, /Codex chat/);
  assert.equal(attachTitles(groupSessions(bursts([event(0)])), {codexHome:path.join(home, 'missing')}).length, 1);
});

test('session queries aggregate sources and paginate conversation independently of exact shell matches', async t => {
  const root = temp(t), home = temp(t);
  const events = [event(0), event(120_000, {source:'test', gdliSession:'npm-tests'}), event(240_000, {threadId:other})];
  storeEvents(root, events);
  transcript(home, [meta(thread), message(1, 'user', 'What should the game do?'),
    message(60_000, 'assistant', 'Context between bursts.'), message(180_000, 'assistant', 'Final result.')]);
  const queries = createQueries(root, {codexHome:home});
  const list = queries.sessions();
  assert.equal(list.matched, 2);
  const session = list.sessions.find(s => s.threadId === thread);
  assert.equal(session.count, 2);
  const detail = await queries.session({id:session.id, rows:2});
  assert.equal(detail.contextStatus, 'available');
  assert.equal(detail.matched, 4);
  assert.equal(detail.timeline.length, 2);
  const next = await queries.session({id:session.id, rows:2, offset:2});
  assert.equal(detail.timeline[1].messages.length, 2);
  assert.equal(next.timeline[0].type, 'burst');
  assert.equal(next.timeline[1].messages[0].text, 'Final result.');
  assert.equal(next.startedAt, detail.startedAt);
  const burstDetail = await queries.detail({burst:session.bursts[0].id});
  assert.equal(burstDetail.session.id, session.id);
  await assert.rejects(queries.session({id:'missing'}), /no retained bursts/);
});

test('session HTML escapes public content and titles and keeps burst detail links', async t => {
  const session = groupSessions(bursts([event(0)]))[0];
  session.title = '<script>title</script>';
  const page = ui.sessionPage({session, timeline:[{type:'message', kind:'request', text:'<img onerror="bad">', at}],
    rows:50, offset:0, matched:1, contextStatus:'available'}, {});
  assert.match(page, /&lt;script&gt;/);
  assert.match(page, /&lt;img/);
  assert.doesNotMatch(page, /<script>title|<img onerror/);
  const table = ui.sessionTable([session]);
  assert.match(table, /\/session\?/);
  assert.match(ui.sessionPage({session, timeline:[{type:'burst', burst:session.bursts[0]}], rows:50, offset:0, matched:1}, {}), /\/burst\?/);
});

test('existing burst excerpt matching remains available', async t => {
  const home = temp(t), call = 'shell-1';
  transcript(home, [meta(thread), message(1, 'user', 'Original request'),
    row(2, 'response_item', {type:'function_call', name:'exec_command', call_id:call}),
    row(3, 'response_item', {type:'function_call_output', call_id:call, output:'ok'}),
    message(4, 'assistant', 'Original response', {phase:'final'})]);
  const events = [event(2, {toolCallId:call})], values = bursts(events);
  await attachContext(values, events, {codexHome:home});
  assert.equal(values[0].context.matched, 1);
  assert.match(values[0].context.summary, /Original request/);
});


test('HTTP dashboard exposes sessions, conversation pages and parent links without breaking burst pages', async t => {
  const root = temp(t);
  storeEvents(root, [event(0), event(120_000, {source:'test'})]);
  const {startDashboard} = require('../addons/godot_agent_cli/cli/src/trace-dashboard');
  const dashboard = await startDashboard(root, {port:0});
  t.after(() => dashboard.close());
  const list = await fetch(dashboard.url + 'sessions');
  assert.equal(list.status, 200);
  const html = await list.text();
  assert.match(html, /Sessions/);
  const id = groupSessions(bursts([event(0)]))[0].id;
  const detail = await fetch(dashboard.url + 'session?id=' + id);
  assert.equal(detail.status, 200);
  assert.match(await detail.text(), /Command burst/);
  const overview = await fetch(dashboard.url);
  assert.match(await overview.text(), /Recent sessions/);
  const first = createQueries(root).list().bursts[0];
  const burst = await fetch(dashboard.url + 'burst?id=' + first.id);
  assert.equal(burst.status, 200);
  assert.match(await burst.text(), /session\?id=/);
  const inline = await fetch(dashboard.url + 'burst?id=' + first.id + '&embed=1');
  assert.equal(inline.status, 200);
  assert.match(inline.headers.get('content-security-policy'), /frame-src 'self'/);
  assert.match(inline.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(burst.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const embedded = await inline.text();
  assert.match(embedded, /class="embedded-burst"/);
  assert.match(embedded, /name="embed" value="1"/);
  assert.doesNotMatch(embedded, /class="app-header"|data-console-panel/);
  assert.match(embedded, /class="call-filters/);
  assert.equal((await fetch(dashboard.url + 'session?id=unknown')).status, 404);
  assert.equal((await fetch(dashboard.url + 'sessions?rows=999999')).status, 400);
});


test('Desktop message copies with different protocol IDs are deduplicated, repeated later turns remain', async t => {
  const home = temp(t);
  transcript(home, [meta(thread), row(0, 'turn_context', {turn_id:'turn-1'}),
    message(1, 'user', 'Same request', {id:'response-id-1'}),
    row(2, 'event_msg', {type:'item_completed', item:{type:'UserMessage', id:'desktop-id-1', content:[{type:'text', text:'Same request'}]}}),
    row(120_000, 'turn_context', {turn_id:'turn-2'}),
    message(120_001, 'user', 'Same request', {id:'response-id-2'}),
    row(120_002, 'event_msg', {type:'item_completed', item:{type:'UserMessage', id:'desktop-id-2', content:[{type:'text', text:'Same request'}]}})]);
  const context = await readConversation(thread, {codexHome:home});
  assert.equal(context.messages.length, 2);
  assert.deepEqual(context.messages.map(m => m.turnId), ['turn-1', 'turn-2']);
});


test('overlapping command parents remain separate bursts inside the same chat', () => {
  const values = bursts([event(0, {durationMs:500, toolCallId:'parallel-a'}), event(100, {toolCallId:'parallel-b'})]);
  assert.equal(values.length, 2);
  assert.equal(groupSessions(values).length, 1);
});


test('conversation runs collapse as a unit and preserve independent message and inline burst disclosures', () => {
  const session = groupSessions(bursts([event(0), event(120_000)]))[0];
  const timeline = [
    {type:'message', kind:'request', at:later(-60_000), text:'Before burst'},
    {type:'burst', at, burst:session.bursts[0]},
    {type:'message', kind:'request', at:later(10_000), text:'First context'},
    {type:'message', kind:'response', at:later(30_000), text:'Second context'},
    {type:'burst', at:later(120_000), burst:session.bursts[1]},
  ];
  const grouped = groupTimeline(timeline);
  assert.deepEqual(grouped.map(item => item.type), ['conversation', 'burst', 'conversation', 'burst']);
  assert.equal(grouped[2].messages.length, 2);
  const html = ui.sessionPage({session, timeline:grouped, startedAt:later(-60_000), matched:4, rows:50, offset:0, contextStatus:'available'}, {});
  assert.equal((html.match(/<details open data-conversation-group/g) || []).length, 2);
  assert.equal((html.match(/<details open class="session-message/g) || []).length, 3);
  assert.equal((html.match(/<details data-inline-burst/g) || []).length, 2);
  assert.match(html, /Conversation · 2 messages/);
  assert.match(html, />\+1m<\/time>/);
  assert.match(html, /data-burst-src="[^" ]*embed=1/);
  assert.doesNotMatch(html, /<iframe[^>]+ src=/); // No eager burst requests.
  assert.match(html, /Collapse conversations/);
  assert.match(html, /First context/);
  assert.match(html, /Second context/);
});


test('viewing a session reads local context without persisting transcripts', async t => {
  const root = temp(t), home = temp(t);
  storeEvents(root, [event(0)]);
  transcript(home, [meta(thread), message(1, 'user', 'Private local conversation')]);
  const queries = createQueries(root, {codexHome:home});
  const id = queries.sessions().sessions[0].id;
  assert.equal((await queries.session({id})).contextStatus, 'available');
  assert.equal(fs.existsSync(path.join(root, '.gdli/traces/sessions')), false);
  const otherMachine = createQueries(root, {codexHome:path.join(home, 'missing')});
  assert.equal((await otherMachine.session({id})).contextStatus, 'unavailable');
});

test('session lists never open rollout files and chat titles remain bounded and redacted', t => {
  const root = temp(t), home = temp(t);
  storeEvents(root, [event(0)]);
  const rollout = transcript(home, [meta(thread), message(1, 'user', 'Only explicit context can read this')]);
  fs.writeFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({id:thread, thread_name:'secret: abcdefghijkl ' + 'title '.repeat(100), updated_at:at}));
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(file, rollout);
    return read(file, ...args);
  });
  const list = createQueries(root, {codexHome:home}).sessions();
  assert.match(list.sessions[0].title, /secret: \[redacted\]/);
  assert.doesNotMatch(list.sessions[0].title, /abcdefghijkl/);
  assert.ok(list.sessions[0].title.length <= 200);
});
