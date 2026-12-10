const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { isRunning, terminateProcess } = require('../addons/godot_agent_cli/cli/src/processes');

async function assertExited(pid, reason) {
  const deadline = Date.now() + 3000;
  while (isRunning(pid) && Date.now() < deadline) await delay(50);
  assert.equal(isRunning(pid), false, 'Agent child ' + pid + ' survived ' + reason);
}

function removeFixture(project) {
  // Windows can briefly retain an inherited handle after the job has exited.
  return rm(project, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
}

test('Windows benchmark closes detached agent children on exit and timeout', {
  skip: process.platform !== 'win32', timeout: 20_000,
}, async () => {
  const { runAgent } = await import('../scripts/benchmark/process.mjs');
  const project = mkdtempSync(path.join(tmpdir(), 'godot-benchmark-job-test-'));
  const log = path.join(project, 'agent.log');
  const errors = path.join(project, 'errors.log');
  try {
    for (const hang of [false, true]) {
      const program = `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          detached: true, stdio: 'ignore', windowsHide: true,
        });
        child.unref();
        console.log(child.pid);
        if (${hang}) setInterval(() => {}, 1000);
      `;
      const result = await runAgent(process.execPath, ['-e', program], project, process.env, log, errors, 4);
      const output = readFileSync(log, 'utf8').trim();
      assert.match(output, /^\d+$/, readFileSync(errors, 'utf8'));
      const pid = Number(output);
      try {
        assert.equal(result.timedOut, hang);
        if (!hang) assert.equal(result.code, 0);
        await assertExited(pid, hang ? 'timeout' : 'exit');
      } finally {
        await terminateProcess(pid);
      }
    }
  } finally {
    await removeFixture(project);
  }
});

test('installed benchmark forwards literal arguments and cleans up after cancellation', {
  timeout: 20_000,
}, async () => {
  const { runAgent } = await import('../addons/godot_agent_cli/cli/benchmark/process.mjs');
  const project = mkdtempSync(path.join(tmpdir(), 'godot benchmark cancel-'));
  const log = path.join(project, 'agent.log');
  const errors = path.join(project, 'errors.log');
  const controller = new AbortController();
  const prompt = 'Run things? <test> & $env:GDLI and "quoted text"\nsecond line';
  const program = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {",
    "  detached: process.platform === 'win32', stdio: 'ignore', windowsHide: true,",
    "});",
    "child.unref();",
    "console.log(JSON.stringify({ pid: child.pid, prompt: process.argv[1] }));",
    "setInterval(() => {}, 1000);",
  ].join('\n');
  let attempt;
  let pid;
  try {
    const preCancelled = await runAgent(process.execPath, ['-e', program, prompt], project, process.env,
      log, errors, 10, { signal: AbortSignal.abort() });
    assert.equal(preCancelled.cancelled, true);
    assert.equal(existsSync(log), false);

    attempt = runAgent(process.execPath, ['-e', program, prompt], project, process.env,
      log, errors, 10, { signal: controller.signal });
    let output;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      output = readFileSync(log, 'utf8');
      if (output.endsWith('\n')) break;
      await delay(50);
    }
    assert.ok(output.endsWith('\n'), readFileSync(errors, 'utf8'));
    const observed = JSON.parse(output);
    pid = observed.pid;
    assert.equal(observed.prompt, prompt);
    assert.equal(isRunning(pid), true);

    controller.abort();
    const result = await attempt;
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    await assertExited(pid, 'cancellation');
  } finally {
    controller.abort();
    await attempt?.catch(() => {});
    if (pid && isRunning(pid)) await terminateProcess(pid);
    await removeFixture(project);
  }
});
