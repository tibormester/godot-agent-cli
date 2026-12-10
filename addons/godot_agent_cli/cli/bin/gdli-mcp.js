#!/usr/bin/env node
const readline = require('node:readline');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { projectRoot } = require('../src/client');
const { definitions, getCall, callTool, textResult } = require('../src/mcp-tools');
const { version } = require('../../package.json');

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const instructions = [
  'Use gdli_status first to see the active project and session.',
  'Use gdli_inspect with visible_ui to find game controls and their refs.',
  'Use gdli_click with a ref to check what changed, and gdli_screenshot to see the actual viewport.',
].join(' ');

function serve(project) {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const active = new Map();
  let initialized = false;
  let closed = false;
  const send = (id, result) => {
    if (!closed) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...result }) + '\n');
  };
  const respond = (id, result) => send(id, { result });
  const fail = (id, code, message) => send(id, { error: { code, message } });

  input.on('line', async line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      fail(null, -32700, 'Invalid JSON.');
      return;
    }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      fail(null, -32600, 'Invalid JSON-RPC request.');
      return;
    }

    const { id, method, params } = message;
    if (id === undefined) {
      if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort();
      return;
    }
    if (typeof id !== 'string' && typeof id !== 'number') {
      fail(null, -32600, 'Invalid request ID.');
      return;
    }
    if (method === 'ping') {
      respond(id, {});
      return;
    }
    if (method === 'initialize') {
      if (typeof params?.protocolVersion !== 'string') {
        fail(id, -32602, 'Initialize requires a protocolVersion.');
        return;
      }
      initialized = true;
      respond(id, {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'gdli', version },
        instructions,
      });
      return;
    }
    if (!initialized) {
      fail(id, -32000, 'Initialize the GDLI server first.');
      return;
    }
    if (method === 'tools/list') {
      respond(id, { tools: definitions });
      return;
    }
    if (method !== 'tools/call') {
      fail(id, -32601, 'Method not found: ' + method);
      return;
    }
    let call;
    try {
      call = getCall(params?.name, params?.arguments === undefined ? {} : params.arguments);
    } catch (error) {
      fail(id, -32602, error.message);
      return;
    }
    if (active.has(id)) {
      fail(id, -32600, 'A request with this ID is already running.');
      return;
    }
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const result = await callTool(call, project, controller.signal);
      if (!controller.signal.aborted) respond(id, result);
    } catch (error) {
      if (!controller.signal.aborted) respond(id, { ...textResult(error.message), isError: true });
    } finally {
      active.delete(id);
    }
  });
  input.on('close', () => {
    closed = true;
    for (const controller of active.values()) controller.abort();
  });
}

try {
  const { values } = parseArgs({
    options: { project: { type: 'string' }, config: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  const project = projectRoot(path.resolve(values.project || process.env.CLAUDE_PROJECT_DIR || process.cwd()));
  if (values.help) {
    process.stdout.write('Usage: gdli-mcp [--project PATH] [--config claude|codex]\n');
  } else if (values.config) {
    const args = [__filename, '--project', project];
    const command = process.execPath;
    if (values.config === 'claude') {
      process.stdout.write(JSON.stringify({ mcpServers: { gdli: { type: 'stdio', command, args } } }, null, 2) + '\n');
    } else if (values.config === 'codex') {
      process.stdout.write('[mcp_servers.gdli]\ncommand = ' + JSON.stringify(command) + '\nargs = ' + JSON.stringify(args) + '\n');
    } else {
      throw new Error('--config accepts claude or codex.');
    }
  } else {
    serve(project);
  }
} catch (error) {
  process.stderr.write('gdli-mcp: ' + error.message + '\n');
  process.exitCode = 1;
}
