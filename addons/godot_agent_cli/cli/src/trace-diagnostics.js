const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const clearCommand = 'gdli traces status --clear-errors';
const notice = 'GDLI recording needs attention. Run gdli traces status for details.';
const operationName = /^[a-z][a-z0-9-]{0,47}$/;

function locations(root) {
  const key = createHash('sha256').update(path.resolve(root)).digest('hex');
  return [path.join(root, '.gdli', 'trace-errors'), path.join(os.homedir(), '.gdli', 'trace-errors', key)];
}

// One bounded record per operation. Keep OS messages and arbitrary payloads out of diagnostics.
function recordIssue(root, operation, error, file) {
  if (!operationName.test(operation)) return;
  const code = /^[A-Z][A-Z_0-9]{0,39}$/.test(error?.code) ? error.code : 'INVALID_DATA';
  const data = { operation, code, at: new Date().toISOString() };
  if (file) {
    const relative = path.relative(root, file);
    if (relative.startsWith('.gdli' + path.sep)) data.file = relative.split(path.sep).join('/');
  }
  for (const dir of locations(root)) {
    const tmp = path.join(dir, operation + '.' + randomUUID() + '.tmp');
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, path.join(dir, operation + '.json'));
      return;
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
}

function issues(root, clear = false) {
  const latest = new Map();
  for (const dir of locations(root)) {
    let files;
    try { files = fs.readdirSync(dir); } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) {
        latest.set('read-diagnostics', { operation: 'read-diagnostics', code: error.code });
      }
      continue;
    }
    for (const name of files) {
      const operation = path.basename(name, '.json');
      if (!name.endsWith('.json') || !operationName.test(operation)) continue;
      const file = path.join(dir, name);
      try {
        if (clear) { fs.rmSync(file, { force: true }); continue; }
        const issue = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (issue.operation !== operation || typeof issue.code !== 'string') throw new Error();
        if (!latest.has(operation) || latest.get(operation).at < issue.at) latest.set(operation, issue);
      } catch (error) {
        if (error.code !== 'ENOENT') latest.set(operation, { operation, code: error.code || 'INVALID_DATA' });
      }
    }
  }
  return [...latest.values()].sort((a, b) => a.operation.localeCompare(b.operation));
}

// Probe the nearest existing capture directory without creating a date bucket or event.
function probe(root, source) {
  const now = new Date().toISOString();
  let dir = path.join(root, '.gdli', 'traces', 'events', now.slice(0, 10), source, now.slice(11, 13));
  try {
    while (true) {
      const stat = fs.statSync(dir, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isDirectory()) throw Object.assign(new Error(), { code: 'ENOTDIR' });
        break;
      }
      dir = path.dirname(dir);
    }
    const file = path.join(dir, '.gdli-write-check-' + randomUUID() + '.tmp');
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    recordIssue(root, 'probe-recording', error, dir);
    return false;
  }
}

module.exports = { recordIssue, issues, clearCommand, notice, probe };
