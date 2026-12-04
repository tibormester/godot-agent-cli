import { Plugin } from '@opencode/plugin/effect';
import { Context, Effect, Stream } from 'effect';

// Each invocation gets its own fiber context, including concurrent shells.
const shellCall = Context.Reference('gdli/opencode/shell-call', { defaultValue: () => undefined });
// OpenCode 2.x uses this reference for the parent transcript entry when a
// Code Mode program starts a shell. A missing reference leaves its call unlinked.
const codeModeParent = Context.Reference('@opencode/CodeModeTool/Parent', { defaultValue: () => undefined });

function effort(option) {
  const settings = option?.settings, body = option?.body;
  const value = body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.output_config?.effort ??
    settings?.reasoningEffort ?? settings?.thinkingLevel ?? settings?.thinkingConfig?.thinkingLevel;
  if (typeof value === 'string' && /^(none|off|minimal|low|medium|high|xhigh|max|auto)$/i.test(value)) return value.toLowerCase();
  if (settings?.enableThinking === false || settings?.thinking?.type === 'disabled' || body?.thinking?.type === 'disabled') return 'off';
}

export default Plugin.define({
  id: 'gdli.trace',
  effect: Effect.fn(function* (ctx) {
    const turns = new Map();
    // Step.Started identifies the resolved model (including routing) and the
    // precise message that owns the shell. Parallel sessions remain isolated.
    yield* ctx.event.subscribe({types:['session.step.started']}).pipe(
      Stream.runForEach(({data, location}) => Effect.gen(function* () {
        if (location?.directory !== ctx.location.directory || location?.workspaceID !== ctx.location.workspaceID) return;
        const ref = data.model;
        const turn = {session:data.sessionID, model:ref.providerID + '/' + ref.id, variant:ref.variant};
        turns.set(data.assistantMessageID, turn);
        if (turns.size > 256) turns.delete(turns.keys().next().value);
        // The final catalog includes provider, model and variant overrides.
        // OpenCode caches it. Only consult it once for each assistant message.
        const catalog = yield* ctx.model.list().pipe(Effect.orElseSucceed(() => undefined));
        const model = catalog?.data.find(m => m.providerID === ref.providerID && m.id === ref.id);
        turn.reasoning = effort(model?.variants?.find(v => v.id === ref.variant)) ?? effort(model);
      })),
      Effect.forkScoped({startImmediately:true}),
    );
    yield* ctx.tool.transform(editor => {
      editor.update('shell', tool => {
        const execute = tool.execute;
        tool.execute = (input, context) => Effect.gen(function* () {
          const callID = (context.codemode ? yield* codeModeParent : undefined) ?? context.id;
          return yield* execute(input, context).pipe(Effect.provideService(shellCall, {
            sessionID: context.sessionID, messageID: context.messageID, callID,
          }));
        });
      });
    });
    yield* ctx.shell.hook('create.before', Effect.fn(function* (invocation) {
      const call = yield* shellCall;
      // Clear any inherited marker on manual/child sessions.
      delete invocation.env.GDLI_OPENCODE_CALL;
      delete invocation.env.GDLI_OPENCODE_MESSAGE;
      delete invocation.env.GDLI_OPENCODE_SESSION;
      delete invocation.env.GDLI_OPENCODE_MODEL;
      delete invocation.env.GDLI_OPENCODE_REASONING;
      delete invocation.env.GDLI_OPENCODE_VARIANT;
      if (call) {
        invocation.env.GDLI_OPENCODE_SESSION = call.sessionID;
        invocation.env.GDLI_OPENCODE_MESSAGE = call.messageID;
        invocation.env.GDLI_OPENCODE_CALL = call.callID;
        const turn = turns.get(call.messageID);
        if (turn?.session === call.sessionID) {
          invocation.env.GDLI_OPENCODE_MODEL = turn.model;
          invocation.env.GDLI_OPENCODE_REASONING = turn.reasoning;
          invocation.env.GDLI_OPENCODE_VARIANT = turn.variant;
        }
      }
    }));
  }),
});
