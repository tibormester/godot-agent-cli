const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');

function isRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
  // On Linux signal 0 still succeeds for an exited child awaiting its parent's wait().
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat[stat.lastIndexOf(')') + 2];
      return state !== 'Z' && state !== 'X';
    } catch (error) {
      // /proc may be restricted or unmounted. Continue using signal 0 for liveness.
      if (!['ENOENT', 'ESRCH', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    }
  }
  return true;
}

async function terminateProcess(value) {
  const pid = Number(value);
  // 0 and -1 are special signal targets on POSIX. Never derive a group signal from PID 1.
  if (!/^\d+$/.test(String(value)) || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) {
    throw new Error(`invalid PID '${value}'`);
  }
  if (!isRunning(pid)) return false;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } else {
      // Detached launches own a process group. Older or individually tracked processes may not.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch (error) {
    if (!isRunning(pid)) return false; // Exited between the probe and termination.
    throw error;
  }
  const deadline = Date.now() + 3000;
  while (isRunning(pid)) {
    if (Date.now() >= deadline) throw new Error(`PID ${pid} is still running after termination`);
    await delay(30);
  }
  return true;
}

function readPidFile(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function killTracked(root, mode, expectedPid) {
  const file = path.join(root, '.gdli', `${mode}.pid`);
  // Transient callers always stop their own child, even if a later launch owns the mode file.
  const pid = expectedPid == null ? readPidFile(file) : String(expectedPid);
  if (pid == null) return null;
  try {
    const killed = await terminateProcess(pid);
    if (readPidFile(file) === pid) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return { mode, pid, killed };
  } catch (error) {
    throw new Error(`could not clean up ${mode} PID ${pid}: ${error.message}`);
  }
}

module.exports = { terminateProcess, killTracked };
