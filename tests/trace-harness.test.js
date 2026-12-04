const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { harnessIdentity, runnerStatus } = require('../addons/godot_agent_cli/cli/src/trace-harness');
const { buildReport } = require('../addons/godot_agent_cli/cli/src/trace-report');

const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-harness-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  return root;
}

test('runner availability is independent of identity, safe in nested shells and offline', t => {
  const root = temporary(t);
  const nested = { PI_SESSION_ID:'shared', CLAUDE_CODE_SESSION_ID:'shared' };
  assert.match(harnessIdentity(nested).diagnostic, /Multiple harness/);
  assert.equal(harnessIdentity({...nested, GDLI_HARNESS:'pi'}).threadId, 'pi:shared');
  assert.equal(harnessIdentity({...nested, GDLI_HARNESS:'claude'}).threadId, 'claude:shared');
  assert.equal(harnessIdentity({...nested, GDLI_HARNESS:'human'}).threadId, undefined);
  assert.match(harnessIdentity({GDLI_HARNESS:'bad'}).diagnostic, /Unknown GDLI_HARNESS/);
  assert.match(harnessIdentity({PI_SESSION_ID:'bad id'}).diagnostic, /usable PI_SESSION_ID/);
  assert.match(harnessIdentity({OPENCODE:'1'}).diagnostic, /OPENCODE_SESSION_ID/);
  assert.equal(harnessIdentity({GDLI_SESSION:'bad/name'}).gdliSession, undefined);
  assert.equal(runnerStatus(harnessIdentity({})), null);
  const identity = harnessIdentity({PI_SESSION_ID:'chat'});
  const env = { PATH:root, PATHEXT:'.CMD;.EXE' };
  assert.equal(runnerStatus(identity, env).available, false);
  fs.writeFileSync(path.join(root, process.platform === 'win32' ? 'pi.cmd' : 'pi'), '', {mode:0o700});
  assert.equal(runnerStatus(identity, env).available, true);
});

test('captures all supported shell identities and opens the active human or agent view', t => {
  const root = temporary(t);
  fs.writeFileSync(path.join(root, 'project.godot'), '');
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:GDLI_|CODEX_|CLAUDE|OPENCODE|PI_|AI_AGENT$)/i.test(key)));
  const run = (args, vars) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], {
    cwd:root, env:{...base, GDLI_TRACE:'1', ...vars}, encoding:'utf8', windowsHide:true
  })).data;
  const profiles = [
    ['codex', {CODEX_THREAD_ID:'shared', CODEX_TOOL_CALL_ID:'shell'}, 'shared'],
    ['claude', {CLAUDE_CODE_SESSION_ID:'shared'}, 'claude:shared'],
    ['opencode', {OPENCODE_SESSION_ID:'ses_123'}, 'opencode:ses_123'],
    ['pi', {PI_SESSION_ID:'shared'}, 'pi:shared'],
    ['human', {GDLI_SESSION:'play'}, undefined],
    ['human', {}, undefined],
  ];
  for (const [, env] of profiles) {
    run([], env);
    run([], env);
  }
  for (const [harness, env, thread] of profiles) {
    const report = run(['traces','report','--thread','current','--context'], env);
    assert.equal(report.summary.calls, 2, harness);
    assert.equal(report.summary.bursts, 1);
    assert.equal(report.summary.threads, thread ? 1 : 0);
    assert.equal(report.bursts[0].harness, harness);
    assert.equal(report.bursts[0].threadId, thread);
    assert.equal(report.bursts[0].gdliSession, env.GDLI_SESSION || 'default');
    assert.equal(report.bursts[0].context.status, 'unavailable');
    if (harness !== 'codex') assert.doesNotMatch(report.bursts[0].context.summary, /Codex/);
  }
});

test('human playtests span nearby commands and separate sessions, restarts, idle and overlapping runs', () => {
  const call = (id, minutes, extra = {}) => ({
    id, at:new Date(Date.UTC(2026,0,1,0,minutes)).toISOString(), durationMs:0, source:'development',
    harness:'human', gdliSession:'default', target:'local', verb:'inspect', outcome:'ok', ...extra
  });
  const events = [call('a',0), call('b',5), call('other',6,{gdliSession:'side'}), call('c',7,{verb:'launch',playtestBoundary:'start'}),
    call('d',8,{verb:'launch'}), call('e',9,{verb:'kill',playtestBoundary:'end'}), call('f',10),
    call('g',26,{durationMs:180000}), call('overlap',27)];
  const report = buildReport(events, {limit:events.length});
  assert.deepEqual(report.bursts.map(b => b.eventIds), [['a','b'],['other'],['c','d','e'],['f'],['g'],['overlap']]);
  assert.equal(report.summary.threads, 0);
});
