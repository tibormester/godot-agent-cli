import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import processes from '../../addons/godot_agent_cli/cli/src/processes.js';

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

export function runAgent(args, cwd, env, log, errors, timeout) {
  const started = performance.now();
  const stdout = openSync(log, 'w');
  let stderr;
  let child;
  try {
    stderr = openSync(errors, 'w');
    child = spawn('codex', args, {
      cwd, env, windowsHide: true, detached: !windows, stdio: ['ignore', stdout, stderr],
    });
  } finally {
    closeSync(stdout);
    if (stderr !== undefined) closeSync(stderr);
  }

  return new Promise((resolve, reject) => {
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      stop(child).catch(reject);
    }, timeout * 1000);
    child.once('error', error => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(deadline);
      resolve({ code, timedOut, seconds: (performance.now() - started) / 1000 });
    });
  });
}
