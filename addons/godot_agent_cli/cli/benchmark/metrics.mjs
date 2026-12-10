import { readFileSync } from 'node:fs';
import traceStore from '../src/trace-store.js';

export const tokenFields = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens'];
const codexTokenFields = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'reasoning_output_tokens'];

export function readAgentEvents(log) {
  return readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean).flatMap(line => {
    try {
      const event = JSON.parse(line);
      return typeof event?.type === 'string' ? [event] : [];
    } catch { return []; }
  });
}

export function tokenUsage(events, prompt = '') {
  const turns = events.filter(event => event.type === 'turn.completed');
  const valid = value => Number.isInteger(value) && value >= 0;
  if (turns.length && turns.every(({ usage }) => valid(usage?.input_tokens) && valid(usage?.output_tokens))) {
    const totals = Object.fromEntries(tokenFields.flatMap((field, index) => {
      const values = turns.map(({ usage }) => usage[codexTokenFields[index]]);
      return values.every(valid) ? [[field, values.reduce((sum, count) => sum + count, 0)]] : [];
    }));
    return { source: 'provider', ...totals };
  }
  if (!turns.length && !events.some(event => event.type === 'turn.started')) return null;

  const countWords = value => typeof value === 'string' ? (value.match(/\S+/g)?.length ?? 0) : 0;
  let inputWords = countWords(prompt);
  let outputWords = 0;
  for (const { type, item } of events) {
    if (type !== 'item.completed' || !item) continue;
    switch (item.type) {
      case 'agent_message': outputWords += countWords(item.text); break;
      case 'command_execution':
        outputWords += countWords(item.command);
        inputWords += countWords(item.aggregated_output);
        break;
      case 'mcp_tool_call':
        outputWords += countWords(JSON.stringify(item.arguments, null, 2));
        inputWords += countWords(item.error?.message);
        for (const part of item.result?.content ?? []) {
          if (part.type === 'text') inputWords += countWords(part.text);
        }
        break;
    }
  }
  return { source: 'estimate', inputWords, outputWords,
    inputTokens: Math.ceil(inputWords * 1.33), outputTokens: Math.ceil(outputWords * 1.33) };
}

// The trace records submitted shell batches. Split top-level statements and pipelines
// without treating punctuation inside quoted arguments as separate commands.
function commandNames(command) {
  const wrapper = /\s(?:-Command|-[lc]*c)\s+/i.exec(command);
  if (wrapper) {
    command = command.slice(wrapper.index + wrapper[0].length);
    if (/^['"]/.test(command) && command.at(-1) === command[0]) command = command.slice(1, -1);
  }
  const names = [];
  let quote = '';
  let depth = 0;
  let start = 0;
  function add(end) {
    const statement = command.slice(start, end).trim();
    const match = /^(?:&\s+)?(?:"([^"]+)"|'([^']+)'|([\w.\/\\-]+))(?=\s|$)/.exec(statement);
    if (!match) return;
    const name = (match[1] ?? match[2] ?? match[3]).split(/[\/\\]/).at(-1);
    if (!['if', 'foreach', 'for', 'while', 'return'].includes(name)) names.push(name.toLowerCase());
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if ((char === '`' || (char === '\\' && command[index + 1] === quote)) && quote !== "'") { index++; continue; }
    if (quote) { if (char === quote) quote = ''; continue; }
    // Nested quotes are shell-rendered in Codex's diagnostic command strings.
    if (char === "'" || char === '"') { quote = char; continue; }
    if ('({['.includes(char)) depth++;
    else if (')}]'.includes(char)) depth--;
    else if (depth === 0 && (';|\n'.includes(char) || (char === '&' && command[index + 1] === '&'))) {
      add(index);
      if (command[index + 1] === char) index++;
      start = index + 1;
    }
  }
  add(command.length);
  return names;
}

export function counts(names) {
  const totals = Object.create(null);
  for (const name of names) if (name) totals[name] = (totals[name] ?? 0) + 1;
  return totals;
}

const transportError = /(?:\b(?:ETIMEDOUT|ECONNREFUSED|WSAETIMEDOUT|ECONNRESET|EPIPE)\b|spawn EPERM|connection closed before response|request timed out after \d+ms|failed to connect to (?:the )?(?:MCP|Godot|game)|MCP (?:startup|server).*timed out|GODOT_BRIDGE_(?:TIMEOUT|DISCONNECTED)|BRIDGE_(?:TIMEOUT|DISCONNECTED|NOT_CONNECTED)|GAME_BRIDGE_NOT_CONNECTED|NO_GAME_BRIDGE)/i;
const engineLogError = /Failed to open ['"]user:\/\/logs\//i;
const mcpApprovalUnavailable = /user cancelled MCP tool call|MCP tool call cancelled before approval|interactive approval is unavailable in exec mode/i;

export function agentMetrics(project, events, withGdli) {
  const items = events.filter(event => event.type === 'item.completed').map(event => event.item).filter(Boolean);
  const shell = items.filter(item => item.type === 'command_execution');
  const mcp = items.filter(item => item.type === 'mcp_tool_call');
  const submitted = shell.flatMap(item => commandNames(item.command ?? ''));
  const traces = withGdli ? traceStore.readEvents(project, { source: 'experiment', retainCommands: false }) : [];
  const gdliCommands = traces.map(({ verb, outcome, stage, code, target, durationMs, connectRetries }) =>
    ({ verb, outcome, stage, code, target, durationMs, connectRetries }));
  const gdliInShell = submitted.some(name => /^gdli(?:\.(?:js|ps1|cmd|exe))?$/.test(name)) ||
    shell.some(item => /(?:^|[;|&\s])node(?:\.exe)?\s+['"]?[^;|&\r\n]*?\bgdli\.js[\s'"]/i.test(item.command ?? ''));
  const technicalErrors = gdliCommands.filter(call =>
    call.outcome === 'error' && (transportError.test(call.code ?? '') || call.code === 'timeout'))
    .map(call => `GDLI ${call.verb} (${call.stage}) ${call.code}`);
  for (const { verb, connectRetries } of gdliCommands) {
    if (connectRetries) technicalErrors.push(`GDLI ${verb}: retried ${connectRetries} stalled loopback connection(s)`);
  }
  for (const item of shell) {
    const message = (item.aggregated_output ?? '').split(/\r?\n/).find(line =>
      engineLogError.test(line) || (/^(?:error:|Error:|\s+\+|\{")/.test(line) && transportError.test(line)));
    if (message) technicalErrors.push(message.trim().slice(0, 400));
  }
  for (const item of mcp) {
    const contents = item.result?.content ?? [];
    const messages = [item.error?.message, ...contents.filter(part => part.type === 'text').map(part => part.text)].filter(Boolean);
    for (const message of messages) {
      if (/^game_(?:run|output)$/.test(item.tool) && engineLogError.test(message)) {
        technicalErrors.push(`MCP ${item.tool}: Godot could not write its user log`);
        continue;
      }
      if (item.status !== 'failed') continue;
      let code;
      try { code = JSON.parse(message).code; } catch {}
      if (['TIMEOUT', 'DISCONNECTED', 'GAME_NOT_CONNECTED'].includes(code) ||
          transportError.test(message) || mcpApprovalUnavailable.test(message)) {
        technicalErrors.push(`MCP ${item.tool}: ${message.slice(0, 400)}`);
      }
    }
  }
  return {
    gdliInShell, technicalErrors: [...new Set(technicalErrors)],
    toolCalls: {
      shellCalls: shell.length,
      shellCommands: submitted.length,
      shellByCommand: counts(submitted),
      gdli: gdliCommands.length,
      gdliByVerb: counts(gdliCommands.map(call => call.verb)),
      gdliCommands,
      elemental: gdliCommands.filter(call => call.verb.startsWith('elemental ')).length,
      mcp: mcp.map(item => item.tool),
      mcpByTool: counts(mcp.map(item => `${item.server}.${item.tool}`)),
      fileChanges: items.filter(item => item.type === 'file_change').length,
    },
  };
}

export function inspectAgentLog(project, log, { withGdli, prompt }) {
  const events = readAgentEvents(log);
  return {
    events,
    completed: events.findLast(event => event.type === 'turn.completed'),
    failure: events.findLast(event => event.type === 'turn.failed')?.error?.message,
    tokens: tokenUsage(events, prompt),
    ...agentMetrics(project, events, withGdli),
  };
}
