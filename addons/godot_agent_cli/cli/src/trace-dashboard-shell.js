const path = require('node:path');
const {spawn} = require('node:child_process');
const {terminateProcess} = require('./processes');

const windows = process.platform === 'win32';
const maxOutput = 512 * 1024;
const maxInput = 16 * 1024;
const bootstrap = windows
  ? '[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new(); function global:gdli { & $env:GDLI_DASHBOARD_NODE $env:GDLI_DASHBOARD_CLI @args }'
  : 'gdli() { "$GDLI_DASHBOARD_NODE" "$GDLI_DASHBOARD_CLI" "$@"; }';

function createShell(root, session) {
  const clients = new Set(), buffer = [];
  let child, shellDone, sequence = 0, bytes = 0, closing;

  function send(client, line) {
    if (client.destroyed || client.writableLength > maxOutput) client.destroy();
    else client.write(line);
  }

  function record(kind, text) {
    const id = ++sequence;
    const line = JSON.stringify({id, kind, text}) + '\n';
    const size = Buffer.byteLength(line);
    buffer.push({id, line, size});
    bytes += size;
    while (bytes > maxOutput || buffer.length > 512) bytes -= buffer.shift().size;
    for (const client of clients) send(client, line);
  }

  function open() {
    const env = {...process.env, GDLI_SESSION:session, GDLI_HARNESS:'human',
      GDLI_TRACE_SOURCE:'development', GDLI_TRACE_REVIEW:'0', TERM:'dumb',
      GDLI_DASHBOARD_NODE:process.execPath, GDLI_DASHBOARD_CLI:path.resolve(__dirname, '../bin/gdli.js')};
    const shell = spawn(windows ? 'powershell.exe' : '/bin/sh',
      windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'] : ['-s'],
      {cwd:root, env, shell:false, windowsHide:true, detached:!windows, stdio:['pipe', 'pipe', 'pipe']});
    child = shell;
    shell.stdout.setEncoding('utf8').on('data', text => record('out', text));
    shell.stderr.setEncoding('utf8').on('data', text => record('error', text));
    shell.stdin.on('error', () => {});
    shell.on('error', error => record('error', error.message + '\n'));
    shellDone = new Promise(resolve => shell.once('close', code => {
      if (child === shell) child = undefined;
      if (!closing) record('notice', 'Shell exited' + (code ? ' (' + code + ')' : '') + '. Press Enter with a command to start a new shell.\n');
      resolve();
    }));
    shell.stdin.write(bootstrap + '\n');
    return shell;
  }

  function write(input) {
    if (closing) throw Object.assign(new Error('The dashboard is shutting down.'), {statusCode:503});
    if (typeof input !== 'string' || !input.trim() || input.includes('\0') || Buffer.byteLength(input) > maxInput) {
      throw Object.assign(new Error('Enter a command of at most 16 KiB.'), {statusCode:400});
    }
    const shell = child || open();
    if (shell.stdin.writableLength > maxInput * 4) {
      throw Object.assign(new Error('The shell is still reading its input.'), {statusCode:429});
    }
    record('input', input + '\n');
    shell.stdin.write(input + '\n');
  }

  function stream(response, after) {
    if (clients.size >= 8) throw Object.assign(new Error('Too many console viewers.'), {statusCode:429});
    response.writeHead(200, {'Content-Type':'application/x-ndjson; charset=utf-8'});
    response.flushHeaders();
    clients.add(response);
    response.once('close', () => clients.delete(response));
    for (const event of buffer) if (event.id > after) send(response, event.line);
  }

  function close() {
    if (!closing) closing = (async () => {
      for (const client of clients) client.end();
      if (!child) return;
      const shell = child;
      shell.stdin.end();
      const grace = setTimeout(() => shell.pid && void terminateProcess(shell.pid).catch(() => shell.kill()), 500);
      try { await shellDone; } finally { clearTimeout(grace); }
    })();
    return closing;
  }

  return {write, stream, close};
}

module.exports = {createShell};
