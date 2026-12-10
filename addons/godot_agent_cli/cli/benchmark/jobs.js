const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const {isRunning, withModeLock} = require('../src/processes');
const {normalizeCase, prepareRun, executeRun} = require('./engine');

const CASE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const reservedCaseId = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const RUN_ID = /^run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const active = new Set(['queued', 'running']);
const directory = root => path.join(root, '.gdli', 'benchmarks');
const lock = (root, work) => withModeLock(root, 'benchmark', 'benchmark', work);
const now = () => new Date().toISOString();

function error(statusCode, message) {
  return Object.assign(new Error(message), {statusCode});
}

function write(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', {flag:'wx', mode:0o600});
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, {force:true});
  }
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
}

function entries(dir) {
  try { return fs.readdirSync(dir, {withFileTypes:true}); }
  catch (cause) { if (cause.code !== 'ENOENT') throw cause; return []; }
}

function caseFile(root, id) {
  if (typeof id !== 'string' || !CASE_ID.test(id) || reservedCaseId.test(id)) {
    throw error(400, 'Use a case ID with lowercase words, numbers, and hyphens.');
  }
  return path.join(directory(root), 'cases', id + '.json');
}

function getCase(root, id) {
  const definition = read(caseFile(root, id));
  if (!definition) throw error(404, 'Benchmark case ' + id + ' was not found.');
  return definition;
}

function listCases(root) {
  return entries(path.join(directory(root), 'cases'))
    .filter(item => item.isFile() && item.name.endsWith('.json') && CASE_ID.test(item.name.slice(0, -5)) &&
      !reservedCaseId.test(item.name.slice(0, -5)))
    .map(item => getCase(root, item.name.slice(0, -5)));
}

function saveCase(root, input) {
  let definition;
  try { definition = normalizeCase(input); }
  catch (cause) { throw error(400, cause.message); }
  const file = caseFile(root, definition.id);
  const record = {schema:1, ...definition, updatedAt:now()};
  fs.mkdirSync(path.dirname(file), {recursive:true});
  write(file, record);
  return record;
}

function runDirectory(root, id) {
  if (typeof id !== 'string' || !RUN_ID.test(id)) throw error(400, 'Invalid benchmark run ID.');
  return path.join(directory(root), id);
}

function readRun(dir) {
  const record = read(path.join(dir, 'run.json'));
  if (!record) throw error(404, 'Benchmark run was not found.');
  return record;
}

function view(dir, record) {
  if (!active.has(record.status)) return record;
  if (!Number.isSafeInteger(record.workerPid) || record.workerPid <= 1 || !isRunning(record.workerPid)) {
    // The worker can write its final status and exit between the file read and the liveness check.
    const latest = readRun(dir);
    if (!active.has(latest.status) || latest.workerPid !== record.workerPid) return latest;
    return {...latest, status:'interrupted', error:'The benchmark process exited before recording a result.'};
  }
  return {...record, cancellationRequested:fs.existsSync(path.join(dir, 'cancel.json'))};
}

function getRun(root, id) {
  const dir = runDirectory(root, id);
  return view(dir, readRun(dir));
}

function listRuns(root) {
  return entries(directory(root))
    .filter(item => item.isDirectory() && RUN_ID.test(item.name))
    .flatMap(item => {
      const dir = runDirectory(root, item.name);
      const record = read(path.join(dir, 'run.json'));
      return record ? [view(dir, record)] : [];
    })
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function preview(root, request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw error(400, 'Provide a benchmark run request.');
  }
  const {schema, updatedAt, ...definition} = getCase(root, request.caseId);
  let plan;
  try { plan = prepareRun(root, definition, request); }
  catch (cause) { throw error(400, cause.message); }
  return {plan, fingerprint:createHash('sha256').update(JSON.stringify(plan)).digest('hex')};
}

async function submit(root, request) {
  return lock(root, async () => {
    const {plan, fingerprint} = preview(root, request);
    if (request.expectedFingerprint !== undefined && request.expectedFingerprint !== fingerprint) {
      throw error(409, 'The case or a selected revision changed. Review the inputs again.');
    }
    if (listRuns(root).some(run => active.has(run.status))) {
      throw error(409, 'A benchmark is already running in this project.');
    }
    const id = 'run-' + randomUUID();
    const dir = runDirectory(root, id);
    const file = path.join(dir, 'run.json');
    const record = {schema:1, id, status:'queued', createdAt:now(), plan, attempts:[], workerPid:process.pid};
    fs.mkdirSync(dir, {recursive:true});
    write(file, record);
    let child;
    try {
      const log = fs.openSync(path.join(dir, 'worker.log'), 'a', 0o600);
      try {
        child = spawn(process.execPath, [__filename, fs.realpathSync(root), id], {
          cwd:root, detached:true, windowsHide:true, stdio:['ignore', log, log],
        });
      } finally { fs.closeSync(log); }
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      record.workerPid = child.pid;
      write(file, record);
    } catch (cause) {
      Object.assign(record, {status:'failed', finishedAt:now(), error:cause.message});
      write(file, record);
    } finally { child?.unref(); }
    return view(dir, record);
  });
}

async function cancel(root, id) {
  return lock(root, () => {
    const record = getRun(root, id);
    if (!active.has(record.status)) return record;
    const dir = runDirectory(root, id);
    write(path.join(dir, 'cancel.json'), {requestedAt:now()});
    return getRun(root, id);
  });
}

function readArtifact(root, id, name) {
  const record = getRun(root, id);
  if (typeof name !== 'string' || !record.attempts.some(attempt => Object.values(attempt.artifacts || {}).includes(name))) {
    throw error(404, 'Benchmark artifact was not found.');
  }
  const dir = fs.realpathSync(runDirectory(root, id));
  let file;
  try { file = fs.realpathSync(path.resolve(dir, name)); }
  catch (cause) { if (cause.code === 'ENOENT') throw error(404, 'Benchmark artifact was not found.'); throw cause; }
  const relative = path.relative(dir, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !fs.statSync(file).isFile()) {
    throw error(404, 'Benchmark artifact was not found.');
  }
  const limit = 1024 * 1024;
  const fd = fs.openSync(file, 'r');
  try {
    const data = Buffer.alloc(limit + 1);
    const size = fs.readSync(fd, data);
    return data.toString('utf8', 0, Math.min(size, limit)) + (size > limit ? '\n[Preview truncated]\n' : '');
  } finally { fs.closeSync(fd); }
}

async function worker(root, id) {
  const dir = runDirectory(root, id);
  const file = path.join(dir, 'run.json');
  const record = await lock(root, () => {
    const current = readRun(dir);
    if (current.status !== 'queued' || current.workerPid !== process.pid) return null;
    current.status = 'running';
    current.startedAt = now();
    write(file, current);
    return current;
  });
  if (!record) return;

  const controller = new AbortController();
  const checkCancellation = () => {
    if (fs.existsSync(path.join(dir, 'cancel.json'))) controller.abort();
  };
  const timer = setInterval(checkCancellation, 100);
  let result, failure;
  try {
    checkCancellation();
    if (!controller.signal.aborted) {
      result = await executeRun(root, record.plan, {
        outputDir:dir, signal:controller.signal, onAttempt(attempt) {
          record.attempts.push(attempt);
          write(file, record);
        },
      });
    }
  } catch (cause) { failure = cause; }
  finally { clearInterval(timer); }

  await lock(root, () => {
    checkCancellation();
    record.finishedAt = now();
    if (result) {
      record.attempts = result.attempts;
      if (result.cleanupError) record.cleanupError = result.cleanupError;
    }
    if (controller.signal.aborted) record.status = 'cancelled';
    else if (failure) {
      record.status = 'failed';
      record.error = failure.message;
    } else {
      record.status = 'completed';
      record.passed = result.passed;
    }
    write(file, record);
  });
}

if (require.main === module) worker(process.argv[2], process.argv[3]).catch(cause => {
  console.error(cause);
  process.exitCode = 1;
});

module.exports = {listCases, getCase, saveCase, listRuns, getRun, preview, submit, cancel, readArtifact};
