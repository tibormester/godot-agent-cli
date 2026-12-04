const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {attachCodexContext} = require('../addons/godot_agent_cli/cli/src/trace-context');
const {buildReport} = require('../addons/godot_agent_cli/cli/src/trace-report');

const date = '2026-04-16T23:55:00.123Z';
const row = (type, payload) => ({timestamp: date, type, payload});
const response = (type, fields) => row('response_item', {type, ...fields});
const msg = (role, text, phase) => response('message', {role, phase, content:[{type: role === 'user' ? 'input_text' : 'output_text', text}]});
const event = (type, fields) => row('event_msg', {type, ...fields});
const call = id => response('function_call', {call_id:id, name:'exec_command', arguments:'SECRET'});
const result = id => response('function_call_output', {call_id:id, output:'SECRET'});
const shell = (thread, id, exit) => event('item_completed', {thread_id:thread, item:{
  type:'CommandExecution', id, command:'SECRET', aggregated_output:'SECRET', status:'completed', exit_code:exit
}});

function fixture(t, ids) {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-transcript-'));
  t.after(() => fs.rmSync(codexHome, {recursive:true, force:true}));
  const thread = randomUUID();
  const events = ids.map((toolCallId, i) => ({id:'event-' + i, at:new Date(Date.parse(date) + i * 1000).toISOString(),
    durationMs:1, source:'development', threadId:thread, target:'game', verb:'inspect', outcome:'ok', toolCallId}));
  const bursts = buildReport(events, {limit:20}).bursts;
  function write(rows, {archive = false, meta = thread} = {}) {
    const dir = path.join(codexHome, archive ? 'archived_sessions' : 'sessions/2026/04/16');
    fs.mkdirSync(dir, {recursive:true});
    const file = path.join(dir, 'rollout-2026-04-16T20-00-00-' + thread + '.jsonl');
    fs.writeFileSync(file, [row('session_meta', {id:meta}), ...rows].map(r => JSON.stringify(r)).join('\n') + '\n{"type":');
  }
  return {thread, write, bursts, load:async () => {
    await attachCodexContext(bursts, events, {codexHome});
    return bursts[0].context;
  }};
}

test('nested Codex shell IDs join their completed commands and cite only nearby public messages', async t => {
  const f = fixture(t, ['exec-first', 'exec-first', 'exec-second']);
  f.write([
    event('task_started', {turn_id:'turn'}), msg('user', 'Check the factory spawn.'),
    msg('user', '<environment_context>SECRET</environment_context>'), msg('developer', 'SECRET'),
    msg('assistant', 'I will inspect the factory tile, then retry.', 'commentary'),
    response('custom_tool_call', {name:'exec', call_id:'outer', input:'SECRET'}),
    response('reasoning', {summary:[{text:'SECRET'}], content:'SECRET'}),
    shell(randomUUID(), 'exec-first', 88), shell(f.thread, 'exec-first', 1),
    shell(f.thread, 'exec-second', 0), response('custom_tool_call_output', {call_id:'outer', output:'SECRET'}),
    msg('assistant', 'The retry succeeded on the factory tile.', 'commentary'), msg('user', 'SECRET')
  ]);
  const c = await f.load();
  assert.equal(c.status, 'matched');
  assert.equal(c.matched, 2);
  assert.match(c.summary, /Earlier agent update.*factory tile/);
  assert.deepEqual(c.evidence.filter(e => e.kind === 'tool').map(e => [e.toolCallId, e.text]), [
    ['exec-first', 'Shell exited with code 1'], ['exec-second', 'Shell exited with code 0']
  ]);
  assert.ok(c.evidence.every(e => e.line > 0 && e.at === date && e.toolCallId));
  assert.match(c.evidence.find(e => e.kind === 'response').text, /retry succeeded/);
  assert.doesNotMatch(JSON.stringify(c), /SECRET|88/);
});

test('archived direct calls are matched exactly and a new action or turn limits the response', async t => {
  const f = fixture(t, ['call_one', 'call_on', 'call_two']);
  f.write([
    msg('user', 'Previous user turn'), event('task_complete', {}),
    event('task_started', {turn_id:'current'}), msg('user', 'Check spawn retries'),
    msg('assistant','SECRET','analysis'), call('call_one'), result('call_one'), call('next'),
    msg('assistant','This describes a later command.', 'commentary'),
    call('call_two'), result('call_two'), event('turn_aborted', {}), msg('assistant', 'Wrong turn.', 'final_answer')
  ], {archive:true});
  const c = await f.load();
  assert.deepEqual([c.status, c.matched, c.calls], ['partial', 2, 3]);
  assert.match(c.summary, /User request.*spawn retries/);
  assert.ok(c.evidence.every(e => e.kind !== 'response'));
  assert.doesNotMatch(JSON.stringify(c), /SECRET|Previous user turn|Wrong turn/);
});

test('absent or mismatched transcripts never yield text from a nearby thread or time', async t => {
  const f = fixture(t, ['exec-id']);
  assert.equal((await f.load()).status, 'unavailable');
  f.write([row('session_meta', {id:f.thread}), msg('user','SECRET'), shell(f.thread,'exec-id',0)], {meta:randomUUID()});
  assert.deepEqual((await f.load()).evidence, []);
  f.write([msg('user','SECRET'), shell(f.thread, 'exec-id-other', 0)]);
  assert.deepEqual((await f.load()).evidence, []);
});

test('a direct CLI call keeps its shell exit code and omits internal messages from the surrounding context', async t => {
  const f = fixture(t, ['call-direct']);
  f.write([
    row('turn_context', {turn_id:'one'}), event('user_message', {message:'# Files mentioned by the user:\nSECRET\n## My request for Codex:\nCheck the dock.'}),
    response('message', {role:'assistant', channel:'analysis', content:[{type:'output_text',text:'SECRET'}]}),
    call('call-direct'), event('exec_command_end', {call_id:'call-direct', exit_code:4, stdout:'SECRET'}),
    result('call-direct'), shell(f.thread, 'unrelated', 0), event('agent_message', {message:'This responds to a different call.'})
  ]);
  const c = await f.load();
  assert.equal(c.evidence.find(e => e.kind === 'tool').text, 'Shell exited with code 4');
  assert.match(c.summary, /Check the dock/);
  assert.doesNotMatch(JSON.stringify(c), /SECRET|different call/);
});

test('legacy traces, duplicate parent calls, and very long conversation text stay bounded', async t => {
  const f = fixture(t, Array.from({length:16}, (_, i) => 'shell-' + i).concat(undefined));
  f.write([msg('user','password=SECRET ' + 'spawn '.repeat(3000)),
    ...Array.from({length:16}, (_, i) => shell(f.thread,'shell-' + i,i === 6 ? 1 : 0))]);
  const c = await f.load();
  assert.equal(c.status, 'partial');
  assert.equal(c.matched, 16);
  assert.equal(c.evidence.filter(e => e.kind === 'tool').length, 3);
  assert.ok(c.summary.length < 200 && c.evidence.every(e => e.text.length <= 320));
  assert.doesNotMatch(JSON.stringify(c), /SECRET/);
  const legacy = fixture(t, [undefined]);
  assert.match((await legacy.load()).reason, /No recorded tool call ID/);
});
