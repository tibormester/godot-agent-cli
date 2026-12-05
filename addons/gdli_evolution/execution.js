const path = require('node:path');
const {readJSON} = require('./runtime-state');

// A project can opt into the access its Godot validation needs. The default
// remains stage-specific. Evidence-only judging always stays read-only.
function settings(root, override) {
  const input = override ?? (root ? readJSON(path.join(root,'.gdli/evolution/config.json'), {}).execution : undefined) ?? {};
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'sandbox') ||
      (input.sandbox !== undefined && !['read-only','workspace-write','danger-full-access'].includes(input.sandbox))) {
    throw new Error('Evolution execution requires a known sandbox mode');
  }
  return input;
}

function sandbox(stage, config) {
  return stage === 'judge' ? 'read-only' : config.sandbox ||
    (['investigate','acceptance'].includes(stage) ? 'read-only' : 'workspace-write');
}

function args(stage, config, lastMessage) {
  const mode = sandbox(stage,config);
  return ['exec', ...(mode === 'danger-full-access' ? ['--dangerously-bypass-approvals-and-sandbox'] :
    ['--sandbox',mode,'-c','approval_policy="never"']), '-o',lastMessage];
}

module.exports = {settings, sandbox, args};
