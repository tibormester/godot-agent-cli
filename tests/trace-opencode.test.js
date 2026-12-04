const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {capture, readSession} = require('../addons/godot_agent_cli/cli/src/trace-opencode');

const callEnv = {GDLI_OPENCODE_SESSION:'ses_1', GDLI_OPENCODE_CALL:'call_1', GDLI_OPENCODE_MESSAGE:'msg_a'};
test('OpenCode captures the exact turn and its settings without SQLite', () => {
  const env = {...callEnv, GDLI_OPENCODE_MODEL:'fixture/model', GDLI_OPENCODE_REASONING:'high', GDLI_OPENCODE_VARIANT:'deep'};
  assert.deepEqual(capture(env, 'ses_1'), {toolCallId:'msg_a:call_1', model:'fixture/model', reasoning:'high', variant:'deep'});
  assert.deepEqual(capture(env, 'ses_other'), {});
  assert.deepEqual(capture({OPENCODE_SESSION_ID:'ses_1'}, 'ses_1'), {});
  delete env.GDLI_OPENCODE_REASONING;
  assert.equal(capture(env, 'ses_1').reasoning, undefined);
});

let DatabaseSync;
try { ({DatabaseSync} = require('node:sqlite')); } catch { /* Optional on older Node. */ }
test('OpenCode reads public text by exact session, message and call, including concurrent and repeated IDs', {skip: !DatabaseSync}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-opencode-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const env = {...callEnv, OPENCODE_DB:path.join(root,'test.db')};
  const db = new DatabaseSync(env.OPENCODE_DB);
  db.exec(`
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, data TEXT);
    CREATE TABLE session_part(session_id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, data TEXT);
  `);
  const message = db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
  const add = (id, session, seq, type, value) => message.run(id, session, seq, type, JSON.stringify(value));
  const part = db.prepare('INSERT INTO session_part VALUES(?,?,?,?,?,?)');
  const put = (id, ordinal, type, call, value) => part.run('ses_1',id,ordinal,type,call,JSON.stringify(value));
  add('msg_user','ses_1',1,'user',{text:'Run the test', files:[{path:'sensitive-file'}]});
  add('msg_a','ses_1',2,'assistant',{model:{providerID:'acme',id:'solver',variant:'lab'}});
  put('msg_a',0,'text',null,{text:'Starting the test'});
  put('msg_a',1,'reasoning',null,{text:'private thinking'});
  put('msg_a',2,'tool','call_1',{state:{status:'completed',input:{command:'raw command'},content:['raw output']}});
  add('msg_b','ses_1',3,'assistant',{});
  put('msg_b',0,'text',null,{text:'The board opened'});
  put('msg_b',1,'tool','call_1',{state:{status:'completed'}});
  put('msg_b',2,'tool','call_2',{state:{status:'error'}});
  add('msg_c','ses_other',4,'assistant',{model:{providerID:'hidden',id:'solver'}});
  add('msg_d','ses_1',5,'assistant',{});
  put('msg_d',0,'tool','one',{state:{status:'completed'}});
  add('msg_e','ses_1',6,'assistant',{});
  put('msg_e',0,'text',null,{text:'Now checking the other target.'});
  put('msg_e',1,'tool','two',{state:{status:'completed'}});
  db.close();
  assert.deepEqual(capture(env,'ses_1'), {toolCallId:'msg_a:call_1', model:'acme/solver', variant:'lab'});
  const wanted = new Set(['msg_a:call_1','msg_b:call_1','msg_b:call_2','msg_c:call_1','msg_a:wrong']);
  const result = await readSession('ses_1',wanted,{env});
  assert.deepEqual([...result.matches.keys()], ['msg_a:call_1','msg_b:call_1','msg_b:call_2']);
  assert.equal(result.matches.get('msg_a:call_1').request.text, 'Run the test');
  assert.equal(result.matches.get('msg_a:call_1').commentary.text, 'Starting the test');
  assert.equal(result.matches.get('msg_a:call_1').response.text, 'The board opened');
  assert.equal(result.matches.get('msg_b:call_2').tool.text, 'Tool failed');
  assert.equal(result.matches.get('msg_b:call_2').commentary, undefined);
  assert.doesNotMatch(JSON.stringify([...result.matches.values()]), /raw command|raw output|private thinking|sensitive-file/);
  assert.equal((await readSession('ses_other',wanted,{env})).matches.size,0);
  assert.equal((await readSession('ses_1',wanted,{env:{OPENCODE_DB:path.join(root,'missing.db')}})).matches.size,0);
  const {attachContext} = require('../addons/godot_agent_cli/cli/src/trace-context');
  const events = [{id:'a',toolCallId:'msg_d:one'}, {id:'b',toolCallId:'msg_e:two'}];
  const burst = {eventIds:['a','b'], threadId:'opencode:ses_1', harness:'opencode'};
  await attachContext([burst], events, {env});
  assert.equal(burst.context.timeline.filter(n => n.text === 'Now checking the other target.').length, 1);
  burst.events = [events[1]];
  await attachContext([burst], events, {env});
  assert.equal(burst.context.timeline[0].position, 'before');
});
