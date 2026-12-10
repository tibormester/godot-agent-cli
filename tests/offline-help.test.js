const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const cli = path.resolve(__dirname, '../addons/godot_agent_cli/cli/bin/gdli.js');

test('offline CLI discovery uses the bundled catalog without starting Godot', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-offline-help-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GDLI_PORT_GAME: '', GDLI_PORT_EDITOR: '', GDLI_TRACE: '0',
    GODOT_BIN: path.join(cwd, 'missing-godot') };
  delete env.GDLI_SESSION;
  function run(...args) {
    return JSON.parse(execFileSync(process.execPath, [cli, '--json', ...args], {
      cwd, env, encoding: 'utf8', timeout: 10000,
    })).data;
  }

  const verbs = run('verbs');
  const wait = verbs.find(verb => verb.name === 'wait');
  assert.equal(wait.target, 'game');
  assert.ok(wait.args.some(arg => arg.name === '--until'));
  assert.deepEqual(run('help', 'wait'), wait);
  assert.ok(run('help', 'input').some(verb => verb.name === 'click'));
  assert.equal(run('help', 'status').target, 'local');

  // Explicit offline discovery does not probe even when asked about an explicit port.
  assert.deepEqual(run('verbs', '--offline', '--headless', '--port', '1'), verbs);
});
