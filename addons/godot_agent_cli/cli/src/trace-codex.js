const os = require('node:os');
const path = require('node:path');
const {readOnly} = require('./trace-sqlite');

function capture(env, sessionId) {
  const toolCallId = env.CODEX_TOOL_CALL_ID;
  if (!toolCallId) return {};
  const file = path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'state_5.sqlite');
  const row = readOnly(file, db => db.prepare('SELECT model, reasoning_effort FROM threads WHERE id = ?').get(sessionId));
  return {toolCallId, model: row?.model, reasoning: row?.reasoning_effort};
}

module.exports = {capture};
