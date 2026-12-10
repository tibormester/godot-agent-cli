const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { isRunning, terminateProcess } = require('../addons/godot_agent_cli/cli/src/processes');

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
        const deadline = Date.now() + 3000;
        while (isRunning(pid) && Date.now() < deadline) await delay(50);
        assert.equal(isRunning(pid), false, `Detached child ${pid} survived agent ${hang ? 'timeout' : 'exit'}`);
      } finally {
        await terminateProcess(pid);
      }
    }
  } finally {
    rmSync(project, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});
