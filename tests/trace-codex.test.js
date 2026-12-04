const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {captureIdentity} = require('../addons/godot_agent_cli/cli/src/trace-harness');

let DatabaseSync;
try { ({DatabaseSync} = require('node:sqlite')); } catch { /* Optional on older Node. */ }

test('Codex snapshots only the active thread model and effort and keeps its shell ID if state disappears',
  {skip:!DatabaseSync}, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-thread-settings-'));
    t.after(() => fs.rmSync(home, {recursive:true, force:true}));
    const file = path.join(home, 'state_5.sqlite');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE threads(id PRIMARY KEY, model, reasoning_effort, first_user_message)');
    db.prepare('INSERT INTO threads VALUES(?, ?, ?, ?)').run('thread-A', 'model-A', 'high', 'never export this');
    db.prepare('INSERT INTO threads VALUES(?, ?, ?, ?)').run('thread-B', 'model-B', 'low', 'never export this');
    db.close();
    const env = {CODEX_HOME:home, CODEX_THREAD_ID:'thread-A', CODEX_TOOL_CALL_ID:'shell-A'};
    const captured = captureIdentity(env);
    assert.deepEqual(captured.agentMetadata, {model:'model-A', reasoning:'high'});
    assert.equal(captured.toolCallId, 'shell-A');
    fs.unlinkSync(file);
    assert.equal(captureIdentity(env).toolCallId, 'shell-A');
    assert.equal(captureIdentity(env).agentMetadata, undefined);
    assert.equal(fs.existsSync(file), false);
  });
