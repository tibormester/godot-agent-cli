import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import processes from '../src/processes.js';

const windows = process.platform === 'win32';

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, ...options,
  });
  if (result.error) throw new Error(`${command}: ${result.error.message}`, { cause: result.error });
  return result;
}

export async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await processes.terminateProcess(child.pid);
}

export async function openEditor(godot, args, env) {
  const child = spawn(godot, args, { env, stdio: 'ignore', detached: !windows });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  return child;
}

const windowsLauncher = Buffer.from(`
  const { spawnSync } = require('node:child_process');
  const [command, ...args] = JSON.parse(process.env.GDLI_BENCHMARK_COMMAND);
  delete process.env.GDLI_BENCHMARK_NODE;
  delete process.env.GDLI_BENCHMARK_LAUNCHER;
  delete process.env.GDLI_BENCHMARK_COMMAND;
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
`).toString('base64');

export function runAgent(command, args, cwd, env, log, errors, timeout, { signal } = {}) {
  if (signal?.aborted) return Promise.resolve({ code: null, timedOut: false, cancelled: true, seconds: 0 });
  const started = performance.now();
  const stdout = openSync(log, 'w');
  let stderr;
  let child;
  try {
    stderr = openSync(errors, 'w');
    const options = { cwd, env, windowsHide: true, detached: !windows, stdio: ['ignore', stdout, stderr] };
    if (windows) {
      const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const wrapper = fileURLToPath(new URL('./agent-job.ps1', import.meta.url));
      options.env = { ...env, GDLI_BENCHMARK_NODE: process.execPath, GDLI_BENCHMARK_LAUNCHER: windowsLauncher,
        GDLI_BENCHMARK_COMMAND: JSON.stringify([command, ...args]) };
      child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', wrapper], options);
    } else child = spawn(command, args, options);
  } finally {
    closeSync(stdout);
    if (stderr !== undefined) closeSync(stderr);
  }

  return new Promise((resolve, reject) => {
    let interruption;
    let termination;
    function interrupt(reason) {
      if (interruption || child.exitCode !== null || child.signalCode !== null) return;
      interruption = reason;
      if (windows) child.kill(); // Closing the job handle terminates every descendant.
      else termination = stop(child).catch(reject);
    }
    const onAbort = () => interrupt('cancelled');
    const deadline = setTimeout(() => interrupt('timeout'), timeout * 1000);
    function finish() {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', error => {
      finish();
      reject(error);
    });
    child.once('close', async code => {
      finish();
      await termination;
      resolve({ code, timedOut: interruption === 'timeout',
        ...(interruption === 'cancelled' && { cancelled: true }), seconds: (performance.now() - started) / 1000 });
    });
  });
}
