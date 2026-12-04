// Pi starts a fresh process for each native shell tool. Scope the identifier to
// that process tree so concurrent tools and scripts that call GDLI keep their IDs.
export default function gdliTraceCalls(pi) {
  pi.on('tool_call', (event, ctx) => {
    if (!['bash', 'powershell'].includes(event.toolName)) return;
    const command = event.input?.command;
    const session = ctx.sessionManager.getSessionId();
    if (typeof command !== 'string' || !command.trim() || typeof session !== 'string' ||
        typeof event.toolCallId !== 'string' || event.toolCallId.length > 512) return;
    // These directives have to be at the beginning of a PowerShell script.
    if (event.toolName === 'powershell' && /^\s*(?:#requires|using\s|param\s*\(|\[cmdletbinding\b)/im.test(command)) return;
    const binding = Buffer.from(JSON.stringify([session, event.toolCallId])).toString('base64url');
    const prefix = event.toolName === 'powershell' ? "$env:GDLI_PI_CALL = '" : "export GDLI_PI_CALL='";
    event.input.command = prefix + binding + "'\n" + command;
  });
}
