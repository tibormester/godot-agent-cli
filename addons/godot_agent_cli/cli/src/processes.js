const { execFileSync } = require('child_process');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');
const { send, identify } = require('./client');
const { currentSession, sessionDir, sameProject, matchesIdentity } = require('./sessions');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validPid(pid) {
  return Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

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
  if (!/^\d+$/.test(String(value)) || !validPid(pid)) {
    throw new Error(`invalid PID '${value}'`);
  }
  if (!isRunning(pid)) return false;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } else {
      // Directly spawned detached children own a process group.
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

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function ownerPath(root, mode, session) {
  return path.join(sessionDir(root, session), `${mode}.owner.json`);
}

function validateOwner(record, root, mode, session, file) {
  if (!record || typeof record.launch_id !== 'string' || !UUID.test(record.launch_id) ||
      !validPid(record.pid) || record.mode !== mode || record.session !== session ||
      !sameProject(record.project, root) ||
      !(record.port === null || (Number.isInteger(record.port) && record.port > 0 && record.port <= 65535))) {
    throw new Error(`invalid ownership record at ${file}; inspect the record and close the instance manually`);
  }
}

function readOwner(root, mode, session = currentSession()) {
  const file = ownerPath(root, mode, session);
  const text = readText(file);
  if (text === null) return null;
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw new Error(`invalid ownership record at ${file}; inspect the record and close the instance manually`);
  }
  validateOwner(record, root, mode, session, file);
  return record;
}

// Writes and removals run under the same session/mode lock as spawn and shutdown.
function writeOwner(root, mode, session, record) {
  const file = ownerPath(root, mode, session);
  validateOwner(record, root, mode, session, file);
  const existing = readOwner(root, mode, session);
  if (existing && existing.launch_id !== record.launch_id) throw new Error(`${file} already tracks a different launch`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function removeOwner(root, mode, session, launchId) {
  if (readOwner(root, mode, session)?.launch_id !== launchId || !launchId) return false;
  const dir = sessionDir(root, session);
  fs.rmSync(path.join(dir, `${mode}-${launchId}.port`), { force: true });
  fs.unlinkSync(ownerPath(root, mode, session));
  return true;
}

function checkLegacy(root, mode, session = currentSession()) {
  const file = path.join(sessionDir(root, session), `${mode}.pid`);
  const raw = readText(file);
  if (raw === null) return null;
  const pid = Number(raw);
  if (!/^\d+$/.test(raw) || !validPid(pid)) throw new Error(`invalid legacy PID record at ${file}; inspect it manually`);
  if (isRunning(pid)) {
    throw new Error(`legacy ${mode} PID ${pid} has no verified ownership. Close the old Godot instance if you recognize it. If the PID belongs to another application, move this stale record aside: ${file}`);
  }
  fs.unlinkSync(file);
  return { mode, pid, killed: false };
}

// Each contender has a unique claim, first empty while choosing a ticket, then atomically
// numbered. Equal tickets are ordered by claim name (Lamport's bakery algorithm).
// A crashed client leaves only uniquely named files that can safely be retired after it exits.
function otherClaims(dir, own) {
  const claims = [];
  for (const name of fs.readdirSync(dir)) {
    const match = /^(\d+)-([0-9a-f-]+)\.lock$/.exec(name);
    if (name === own || !match || !UUID.test(match[2])) continue;
    const pid = Number(match[1]);
    if (!validPid(pid)) continue;
    const file = path.join(dir, name);
    if (!isRunning(pid)) {
      fs.rmSync(file, { force: true });
      fs.rmSync(file + '.tmp', { force: true });
      continue;
    }
    const value = readText(file);
    if (value === null) continue;
    const ticket = Number(value);
    if (!Number.isSafeInteger(ticket) || ticket < 0) throw new Error(`invalid lifecycle lock at ${file}`);
    claims.push({ name, ticket });
  }
  return claims;
}

async function withModeLock(root, mode, session, fn) {
  const dir = path.join(sessionDir(root, session), `${mode}.locks`);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${process.pid}-${randomUUID()}.lock`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  try {
    const ticket = otherClaims(dir, name).reduce((highest, c) => Math.max(highest, c.ticket), 0) + 1;
    fs.writeFileSync(file + '.tmp', String(ticket), { flag: 'wx', mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    const deadline = Date.now() + 60000;
    for (;;) {
      const ahead = otherClaims(dir, name).find((c) => c.ticket < ticket || (c.ticket === ticket && c.name < name));
      if (!ahead) break;
      if (Date.now() >= deadline) throw new Error(`timed out waiting for the ${session}/${mode} lifecycle lock held by ${ahead.name}`);
      await delay(40);
    }
    return await fn();
  } finally {
    fs.rmSync(file + '.tmp', { force: true });
    fs.rmSync(file, { force: true });
  }
}

async function identifyOwner(root, mode, session, owner) {
  const dir = sessionDir(root, session);
  const candidates = new Set([
    owner.port,
    Number(readText(path.join(dir, `${mode}-${owner.launch_id}.port`))),
    Number(readText(path.join(dir, `${mode}.port`))),
  ]);
  for (const port of candidates) {
    const identity = await identify(port, owner);
    if (identity) return identity;
  }
  return null;
}

async function stopOwned(root, mode, session, expectedLaunchId) {
  const owner = readOwner(root, mode, session);
  if (expectedLaunchId != null && owner?.launch_id !== expectedLaunchId) return null;
  if (!owner) return checkLegacy(root, mode, session);
  const { pid, launch_id: launchId } = owner;
  const retire = (killed) => {
    removeOwner(root, mode, session, launchId);
    return { mode, pid, killed };
  };
  if (!isRunning(pid)) return retire(false);
  try {
    const identity = await identifyOwner(root, mode, session, owner);
    if (!identity) throw new Error('no published listener confirmed the launch identity');
    const reply = await send(identity.port, '__gdli_shutdown', identity, undefined, { timeoutMs: 2000 });
    if (reply?.ok === false && reply.err?.code === 'manual_close') throw new Error(reply.err.message);
    if (!reply?.ok || !matchesIdentity(reply.data, identity) || reply.data.shutdown_requested !== true) {
      throw new Error('shutdown was not acknowledged by the verified instance');
    }
  } catch (error) {
    if (!isRunning(pid)) return retire(false);
    throw new Error(`could not stop ${session}/${mode} PID ${pid}: ${error.message}; close the instance manually and retry`);
  }
  const deadline = Date.now() + 5000;
  while (isRunning(pid)) {
    if (Date.now() >= deadline) {
      const action = mode === 'editor' ? 'check the editor for a save or quit prompt' : 'close the instance manually';
      throw new Error(`${session}/${mode} PID ${pid} acknowledged shutdown but is still running; ${action} and retry`);
    }
    await delay(50);
  }
  return retire(true);
}

async function killTracked(root, mode, expectedPid, session = currentSession(), expectedLaunchId) {
  return withModeLock(root, mode, session, () => {
    if (expectedPid != null && readOwner(root, mode, session)?.pid !== expectedPid) return null;
    return stopOwned(root, mode, session, expectedLaunchId);
  });
}

module.exports = {
  isRunning, terminateProcess, checkLegacy, readOwner, writeOwner, removeOwner, identifyOwner,
  withModeLock, stopOwned, killTracked,
};
