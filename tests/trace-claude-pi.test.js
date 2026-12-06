const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {hook} = require('../addons/godot_agent_cli/cli/harnesses/claude/hook.cjs');
const {consume} = require('../addons/godot_agent_cli/cli/src/trace-shell-binding');
const claude = require('../addons/godot_agent_cli/cli/src/trace-claude');
const pi = require('../addons/godot_agent_cli/cli/src/trace-pi');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-native-session-'));
  t.after(() => fs.rmSync(home, {force:true, recursive:true}));
  const session = randomUUID(), file = path.join(home, session + '.jsonl');
  const write = rows => fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
  return {home, session, file, write};
}

test('Claude binds only the direct invocation and follows the linked branch past inert attachment rows', async t => {
  const {home, session, file, write} = fixture(t);
  const row = (id, parent, role, content) => ({uuid:id, parentUuid:parent, sessionId:session, type:role, message:{model:'model-x', content}, effort:'high'});
  const user = row('u', null, 'user', 'Inspect the gate');
  const shell = row('a', 'u', 'assistant', [{type:'thinking', thinking:'PRIVATE'}, {type:'text', text:'Checking the gate'},
    {type:'tool_use', id:'toolu_1', name:'Bash', input:{command:'PRIVATE'}}]);
  const result = row('r', 'a', 'user', [{type:'tool_result', tool_use_id:'toolu_1', content:'PRIVATE'}]);
  const attachment = {uuid:'x', parentUuid:'r', type:'attachment', sessionId:session, attachment:{text:'PRIVATE'}};
  write([user, shell, result, attachment, row('end','x','assistant',[{type:'text', text:'Gate is open'}]), row('fork','u','assistant','WRONG BRANCH')]);
  const input = {hook_event_name:'PreToolUse', permission_mode:'default', tool_name:'Bash', tool_use_id:'toolu_1', session_id:session,
    transcript_path:file, effort:{level:'high'}, tool_input:{command:'node "./addons/godot_agent_cli/cli/bin/gdli.js" inspect && echo later', timeout:800}};
  const out = hook(input, home).hookSpecificOutput;
  assert.equal(out.permissionDecision, undefined);
  assert.equal(out.updatedInput.timeout, 800);
  assert.match(out.updatedInput.command, /^node "[^"]+\/gdli\.js" --gdli-trace-call=\S+ inspect && echo later$/);
  const argv = ['node','gdli',out.updatedInput.command.split(' ')[2],'inspect'];
  const env = {CLAUDE_CODE_SESSION_ID:session};
  consume(argv, env);
  assert.deepEqual(argv, ['node','gdli','inspect']);
  assert.deepEqual(claude.capture(env, session, home), {toolCallId:'toolu_1', model:'model-x', reasoning:'high'});
  const {matches, timeline} = await claude.readSession(session, new Set(['toolu_1']), {userHome:home, claudeHome:home});
  assert.equal(matches.get('toolu_1').request.text, 'Inspect the gate');
  assert.deepEqual(timeline.map(x => [x.kind, x.text]), [['commentary','Checking the gate'], ['response','Gate is open']]);
  assert.doesNotMatch(JSON.stringify([...matches]), /PRIVATE|WRONG BRANCH/);
  assert.equal(hook({...input, permission_mode:'auto'}, home), undefined);
  assert.equal(hook({...input, tool_input:{command:'echo "gdli inspect"'}}, home), undefined);
  assert.equal(hook({...input, tool_input:{command:'node ./other/gdli.js inspect'}}, home), undefined);
  assert.equal(hook({...input, tool_input:{command:out.updatedInput.command}}, home), undefined);
  assert.deepEqual(claude.capture({CLAUDE_EFFORT:'low'}, session, home), {reasoning:'low'});
  consume(['node','gdli','--gdli-trace-call=' + Buffer.from(JSON.stringify([session,null,'main','medium'])).toString('base64url')], env);
  assert.equal(claude.capture(env, session, home).toolCallId, undefined);
});

test('Claude binds a GDLI invocation that follows a leading cd, on both shells', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-native-session-'));
  t.after(() => fs.rmSync(home, {force:true, recursive:true}));
  const input = {hook_event_name:'PreToolUse', permission_mode:'default', tool_name:'Bash', tool_use_id:'toolu_2', session_id:randomUUID(),
    transcript_path:path.join(home, 'fake.jsonl'), effort:{level:'medium'}};
  const run = command => hook({...input, tool_input:{command}}, home);
  const bash = run('cd /c/Users/tibor/Desktop/game && gdli inspect --ui').hookSpecificOutput;
  assert.match(bash.updatedInput.command, /^cd \/c\/Users\/tibor\/Desktop\/game && gdli --gdli-trace-call=\S+ inspect --ui$/);
  const quoted = run('cd "C:\\game dir" && gdli status').hookSpecificOutput;
  assert.match(quoted.updatedInput.command, /^cd "C:\\game dir" && gdli --gdli-trace-call=\S+ status$/);
  const powershell = run('cd "C:\\game dir"\ngdli status').hookSpecificOutput;
  assert.match(powershell.updatedInput.command, /^cd "C:\\game dir"\ngdli --gdli-trace-call=\S+ status$/);
  const chained = run('cd a && cd b && gdli status').hookSpecificOutput;
  assert.match(chained.updatedInput.command, /^cd a && cd b && gdli --gdli-trace-call=\S+ status$/);
  // A cd that leads to something other than a direct GDLI invocation is still left alone.
  assert.equal(run('cd /tmp && echo "mentions gdli but does not run it"'), undefined);
  assert.equal(run('cd /tmp && timeout 20 gdli status'), undefined);
});

test('Claude conversation reader follows an edited message onto its live branch', async t => {
  const {home, session, file, write} = fixture(t);
  const row = (id, parent, role, content, at) =>
    ({uuid:id, parentUuid:parent, sessionId:session, type:role, message:{model:'model-x', content}, timestamp:at});
  const u1 = row('u1', null, 'user', 'Fix the bug', '2026-01-01T00:00:00.000Z');
  const fork = row('fork', 'u1', 'user', 'WRONG BRANCH', '2026-01-01T00:00:01.000Z');
  const forkReply = row('forkReply', 'fork', 'assistant', 'ALSO WRONG BRANCH', '2026-01-01T00:00:02.000Z');
  const a1 = row('a1', 'u1', 'assistant',
    [{type:'text', text:'Looking into it'}, {type:'tool_use', id:'toolu_1', name:'Bash', input:{command:'ls'}}], '2026-01-01T00:00:03.000Z');
  const r1 = row('r1', 'a1', 'user', [{type:'tool_result', tool_use_id:'toolu_1', content:'ok'}], '2026-01-01T00:00:04.000Z');
  const a2 = row('a2', 'r1', 'assistant', [{type:'text', text:'Fixed it'}], '2026-01-01T00:00:05.000Z');
  write([u1, fork, forkReply, a1, r1, a2]);
  const input = {hook_event_name:'PreToolUse', permission_mode:'default', tool_name:'Bash', tool_use_id:'toolu_1', session_id:session,
    transcript_path:file, effort:{level:'high'}, tool_input:{command:'gdli inspect'}};
  hook(input, home); // Establishes the main-transcript pointer the same way a real call would.
  const result = await claude.readConversation(session, {userHome:home, claudeHome:home});
  assert.equal(result.status, 'available');
  assert.deepEqual(result.messages.map(m => [m.kind, m.text]), [
    ['request', 'Fix the bug'], ['commentary', 'Looking into it'], ['commentary', 'Fixed it'],
  ]);
  assert.doesNotMatch(JSON.stringify(result.messages), /WRONG BRANCH/);
  assert.deepEqual(result.archives, [{file, kind:'jsonl'}]);
  assert.equal((await claude.readConversation('not-a-real-session-' + randomUUID(), {userHome:home, claudeHome:home})).status, 'unavailable');
});

test('Claude conversation reader falls back to the local project store without a pointer', async t => {
  const {home, session} = fixture(t);
  const dir = path.join(home, 'projects', 'some-project');
  fs.mkdirSync(dir, {recursive:true});
  const file = path.join(dir, session + '.jsonl');
  const row = (id, parent, role, content, at) =>
    ({uuid:id, parentUuid:parent, sessionId:session, type:role, message:{model:'model-x', content}, timestamp:at});
  fs.writeFileSync(file, [row('u', null, 'user', 'Hello', '2026-01-01T00:00:00.000Z'),
    row('a', 'u', 'assistant', [{type:'text', text:'Hi there'}], '2026-01-01T00:00:01.000Z')]
    .map(r => JSON.stringify(r)).join('\n'));
  const result = await claude.readConversation(session, {userHome:home, claudeHome:home});
  assert.equal(result.status, 'available');
  assert.deepEqual(result.messages.map(m => [m.kind, m.text]), [['request', 'Hello'], ['commentary', 'Hi there']]);
});

test('Pi carries native IDs into concurrent shell trees and reads only the ancestor branch', async t => {
  const {home, session, file, write} = fixture(t);
  const {default:extension} = await import('../addons/godot_agent_cli/cli/harnesses/pi.mjs');
  let handler;
  extension({on:(name, fn) => { assert.equal(name, 'tool_call'); handler = fn; }});
  const ctx = {sessionManager:{getSessionId:() => session}};
  const event = {toolName:'powershell', toolCallId:'call_1|native-response', input:{command:'./run-gdli.ps1'}};
  handler(event, ctx);
  const token = event.input.command.match(/^[$]env:GDLI_PI_CALL = '(\w[\w-]*)'\n\.\/run-gdli\.ps1$/)[1];
  const env = {PI_SESSION_FILE:file, PI_MODEL:'model-pi', PI_REASONING_LEVEL:'medium', GDLI_PI_CALL:token};
  assert.deepEqual(pi.capture(env, session, home), {model:'model-pi', reasoning:'medium', toolCallId:'call_1|native-response'});
  assert.equal(pi.capture(env, randomUUID(), home).toolCallId, undefined);
  const row = (id, parentId, role, content) => ({type:'message', id, parentId, message:{role, content}});
  const head = {type:'session', id:session};
  const call = row('call', 'a', 'assistant', [{type:'thinking', thinking:'PRIVATE'}, {type:'toolCall', name:'powershell', id:event.toolCallId, arguments:{command:'PRIVATE'}}]);
  const result = row('res', 'call', 'toolResult', [{type:'text', text:'PRIVATE'}]);
  result.message.toolCallId = event.toolCallId;
  const rows = [head, row('u', null, 'user','Check this branch'), row('a','u','assistant','Checking now'),
    row('other',null,'user','WRONG BRANCH'), call, result, row('done','res','assistant','Finished')];
  write(rows);
  const options = {piSessionsDir:path.join(home, 'missing'), userHome:home};
  const {matches, timeline} = await pi.readSession(session, new Set([event.toolCallId]), options);
  assert.equal(matches.get(event.toolCallId).request.text, 'Check this branch');
  assert.deepEqual(timeline.map(n => n.text), ['Checking now', 'Finished']);
  assert.doesNotMatch(JSON.stringify([...matches]), /PRIVATE|WRONG BRANCH/);
  write([{...head, id:randomUUID()}, ...rows.slice(1)]);
  assert.equal((await pi.readSession(session, new Set([event.toolCallId]), options)).matches.size, 0);
});
