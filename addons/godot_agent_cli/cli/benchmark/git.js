const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function environment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
}

function options(cwd, extra = {}) {
  return { cwd, env: environment(), windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024, ...extra };
}

function read(cwd, args, extra) {
  return execFileSync('git', args, options(cwd, { stdio: ['ignore', 'pipe', 'pipe'], ...extra }));
}

async function run(cwd, args, signal, extra) {
  return (await exec('git', args, options(cwd, { signal, encoding: 'buffer', ...extra }))).stdout;
}

function repository(root) {
  let directory;
  try { directory = fs.realpathSync(read(root, ['rev-parse', '--show-toplevel']).toString().trim()); }
  catch { throw new Error('Benchmarks need a Git checkout containing the Godot project.'); }
  const projectPath = path.relative(directory, fs.realpathSync(root)).split(path.sep).join('/');
  if (projectPath === '..' || projectPath.startsWith('../') || path.isAbsolute(projectPath)) {
    throw new Error('The Godot project is outside its Git checkout.');
  }
  return { directory, projectPath };
}

function resolve(directory, ref, label) {
  try {
    const sha = read(directory, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString().trim();
    if (commitId.test(sha)) return sha;
  } catch { /* Report the selected ref without repeating Git's environment errors. */ }
  throw new Error(`Cannot resolve ${label} ${JSON.stringify(ref)} to a local Git commit.`);
}

function hasFile(directory, sha, file) {
  try { return read(directory, ['cat-file', '-t', `${sha}:${file}`]).toString().trim() === 'blob'; }
  catch { return false; }
}

function blob(directory, sha, file, label, maxBuffer) {
  try { return read(directory, ['cat-file', 'blob', `${sha}:${file}`], { maxBuffer }); }
  catch { throw new Error(`Cannot read ${label} ${JSON.stringify(file)} at ${sha}.`); }
}

async function materialize(directory, sha, destination, signal) {
  fs.mkdirSync(destination, { recursive: true });
  const index = path.join(path.dirname(destination), `${path.basename(destination)}.index`);
  const env = { ...environment(), GIT_INDEX_FILE: index };
  const workTree = `--work-tree=${destination}`;
  // An alternate index materializes all tracked paths, regardless of export-ignore.
  // It leaves the user's real index, refs and checkout untouched.
  try {
    await run(directory, [workTree, 'read-tree', sha], signal, { env });
    const prefix = `${destination.split(path.sep).join('/')}/`;
    await run(directory, [workTree, 'checkout-index', '--all', `--prefix=${prefix}`], signal, { env, timeout: 180000 });
  } finally {
    fs.rmSync(index, { force: true });
    fs.rmSync(index + '.lock', { force: true });
  }
}

module.exports = { repository, resolve, hasFile, blob, materialize, run, environment, commitId };
