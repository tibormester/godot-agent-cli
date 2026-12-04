// The Claude hook attaches an opaque argument to this invocation only. Consume
// it before parsing, logging, or forwarding user arguments to Godot.
const bindings = new WeakMap();
const prefix = '--gdli-trace-call=';

function consume(argv, env) {
  const token = argv[2];
  if (typeof token !== 'string' || !token.startsWith(prefix)) return;
  argv.splice(2, 1);
  bindings.delete(env);
  if (token.length > 2048) return;
  try {
    const values = JSON.parse(Buffer.from(token.slice(prefix.length), 'base64url').toString());
    if (!Array.isArray(values) || values.length !== 4) return;
    const [session, call, agent, effort] = values;
    if (typeof session !== 'string' || session !== env.CLAUDE_CODE_SESSION_ID ||
        typeof call !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(call) ||
        typeof agent !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(agent)) return;
    bindings.set(env, {session, call, agent, effort:typeof effort === 'string' ? effort : undefined});
  } catch { /* Unknown binding versions leave this command unattributed. */ }
}

module.exports = {consume, binding: env => bindings.get(env)};
