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
