const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const { getCall } = require('../addons/godot_agent_cli/cli/src/mcp-tools');

const entrypoint = path.resolve(__dirname, '../addons/godot_agent_cli/cli/bin/gdli-mcp.js');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9rOU8AAAAASUVORK5CYII=';

async function fixture(t) {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'GDLI MCP project '));
  await fs.writeFile(path.join(project, 'project.godot'), 'config_version=5\n');
  const session = 'mcp-test';
  const directory = path.join(project, '.gdli', 'sessions', session);
  await fs.mkdir(directory, { recursive: true });
  const calls = [];
  const server = net.createServer(socket => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const { id, cmd, params } = JSON.parse(buffer);
      let reply;
      if (cmd === '__gdli_ready') {
        reply = { data: { mode: 'game', port: server.address().port, pid: process.pid, project, session, launch_id: '' } };
      } else if (cmd === 'verbs') {
        reply = { data: ['screenshot', 'inspect', 'click'].map(name => ({ name, target: 'game', module: 'mcp-test' })) };
      } else {
        calls.push(params.tokens);
        const [verb] = params.tokens;
        if (verb === 'screenshot') reply = { data: { width: 1, height: 1, format: 'png', b64: png } };
        if (verb === 'click') reply = { data: {}, diff: { added: ['Menu'], removed: [], changed: [] } };
        if (verb === 'inspect') reply = { ok: false, err: { code: 'not_found', message: 'Fixture has no scene.' } };
      }
      socket.end(JSON.stringify({ id, ok: true, ...reply }) + '\n');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  await fs.writeFile(path.join(directory, 'game.port'), String(server.address().port));

  const proc = spawn(process.execPath, [entrypoint, '--project', project], {
    env: { ...process.env, GDLI_SESSION: session, GDLI_TRACE: '0' },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const exit = new Promise(resolve => proc.once('close', resolve));
  t.after(async () => {
    proc.stdin.end();
    await exit;
    await new Promise(resolve => server.close(resolve));
    await fs.rm(project, { recursive: true, force: true });
  });

  const pending = new Map();
  let stderr = '';
  let counter = 0;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', chunk => { stderr += chunk; });
  readline.createInterface({ input: proc.stdout }).on('line', line => {
    const response = JSON.parse(line);
    pending.get(response.id)?.(response);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++counter;
    const timer = setTimeout(() => reject(new Error('No MCP response: ' + method + '\n' + stderr)), 12000);
    pending.set(id, response => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(response);
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { calls, request, project };
}

test('MCP discovers tools, reuses GDLI routing and returns native image content', async t => {
  const { calls, request, project } = await fixture(t);
  const { result: connection } = await request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' },
  });
  assert.equal(connection.protocolVersion, '2025-06-18');
  assert.deepEqual(connection.capabilities, { tools: {} });

  const { result: catalog } = await request('tools/list');
  assert.ok(catalog.tools.some(tool => tool.name === 'gdli_wait' && tool.inputSchema.properties.until.type === 'string'));
  assert.ok(catalog.tools.some(tool => tool.name === 'gdli_screenshot'));

  const { result: status } = await request('tools/call', { name: 'gdli_status' });
  assert.equal(status.structuredContent.data.project, project);
  assert.equal(status.structuredContent.data.session, 'mcp-test');
  assert.equal(status.structuredContent.data.game, true);

  const { result: capture } = await request('tools/call', {
    name: 'gdli_screenshot', arguments: { target: 'game' },
  });
  assert.deepEqual(capture.content[0], { type: 'image', mimeType: 'image/png', data: png });
  assert.deepEqual(JSON.parse(capture.content[1].text), { width: 1, height: 1 });
  assert.deepEqual(capture.structuredContent, { width: 1, height: 1 });

  const { result: clicked } = await request('tools/call', { name: 'gdli_click', arguments: { ref: 'Canvas/Button With Space' } });
  assert.deepEqual(clicked.structuredContent.diff.added, ['Menu']);
  assert.deepEqual(calls[1], ['click', '--ref', 'Canvas/Button With Space', '--diff', '--ticks', '1']);

  const { result: failure } = await request('tools/call', { name: 'gdli_inspect', arguments: { target: 'game' } });
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.structuredContent.error, { code: 'not_found', message: 'Fixture has no scene.' });

  const { error: invalid } = await request('tools/call', { name: 'gdli_click', arguments: { x: 4 } });
  assert.equal(invalid.code, -32602);
  const { error: injected } = await request('tools/call', { name: 'gdli_click', arguments: { ref: '--editor' } });
  assert.equal(injected.code, -32602);
  assert.equal(calls.length, 3);
});

test('MCP wait arguments preserve GDScript and structured comparison values', () => {
  const until = 'root.has_node("UI/Loading Overlay")';
  assert.deepEqual(getCall('gdli_wait', { until, within: 2 }).argv,
    ['wait', '--game', '--until', until, '--within', '2']);
  assert.deepEqual(getCall('gdli_wait', { node: 'UI/Loading Overlay', property: 'visible', equals: false, within: 0, diff: true }).argv,
    ['wait', '--game', 'UI/Loading Overlay', '--property', 'visible', '--equals', 'false', '--within', '0', '--diff', '--data']);
  assert.throws(() => getCall('gdli_wait', { property: 'visible' }), /property with equals/);
});
