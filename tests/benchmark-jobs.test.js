const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const test = require('node:test');
const jobs = require('../addons/godot_agent_cli/cli/benchmark/jobs');

const cli = path.resolve(__dirname, '../addons/godot_agent_cli/cli/bin/gdli.js');

function fixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli benchmark '));
  t.after(() => fs.rmSync(repo, {recursive:true, force:true}));
  const root = path.join(repo, 'nested game');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {cwd:repo, encoding:'utf8', windowsHide:true}).trim();
  const commit = message => {
    git('add', '--all');
    git('-c', 'user.name=GDLI Test', '-c', 'user.email=gdli@example.test', 'commit', '--quiet', '--no-gpg-sign', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '/** export-ignore\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '.gdli/\n');
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
  fs.writeFileSync(path.join(root, 'state.txt'), 'broken');
  fs.writeFileSync(path.join(root, 'grade.cjs'), [
    "const state = require('node:fs').readFileSync('state.txt', 'utf8');",
    'console.log("observed " + state);',
    'process.exitCode = state === "fixed" ? 0 : 1;',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'slow.cjs'), 'setTimeout(() => {}, 30000);\n');
  const broken = commit('broken fixture');
  fs.writeFileSync(path.join(root, 'state.txt'), 'fixed');
  const fixed = commit('fixed fixture');
  return {root, commit, broken, fixed};
}

const definition = ({broken, fixed}) => ({
  id:'inventory-repair', title:'Inventory repair', projectRef:broken, fixedRef:fixed,
  grader:{kind:'node', path:'grade.cjs', ref:fixed},
});

async function waitUntil(read, ready) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const value = read();
    if (ready(value)) return value;
    assert.ok(Date.now() < deadline, JSON.stringify(value));
    await delay(75);
  }
}

test('CLI verifies pinned revisions in a nested project with export-ignore and preserves evidence', t => {
  const project = fixture(t);
  const file = path.join(project.root, 'case.json');
  fs.writeFileSync(file, JSON.stringify(definition(project)));
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, 'benchmark', ...args, '--json'], {
    cwd:project.root, encoding:'utf8', windowsHide:true, timeout:25000,
  })).data;
  const saved = run('save', file);
  assert.equal(saved.id, 'inventory-repair');
  const result = run('verify', saved.id, '--wait');
  assert.equal(result.status, 'completed');
  assert.equal(result.passed, true);
  assert.deepEqual(result.attempts.map(attempt => [attempt.side, attempt.outcome]), [['baseline', 'fail'], ['candidate', 'pass']]);
  const baselineLog = result.attempts[0].artifacts.grader;
  assert.match(jobs.readArtifact(project.root, result.id, baselineLog), /observed broken/);
  assert.throws(() => jobs.readArtifact(project.root, result.id, 'run.json'), {statusCode:404});
  assert.equal(fs.readFileSync(path.join(project.root, 'state.txt'), 'utf8'), 'fixed');
});

test('a reviewed benchmark request cannot silently use a changed Git ref', async t => {
  const project = fixture(t);
  const saved = jobs.saveCase(project.root, definition(project));
  const request = {caseId:saved.id, mode:'compare', baseline:{projectRef:project.broken}, candidate:{projectRef:'HEAD'}};
  const preview = jobs.preview(project.root, request);
  fs.writeFileSync(path.join(project.root, 'another.txt'), 'new revision');
  project.commit('advance HEAD after review');
  await assert.rejects(jobs.submit(project.root, {...request, expectedFingerprint:preview.fingerprint}), {statusCode:409});
  assert.deepEqual(jobs.listRuns(project.root), []);
});

test('cancelling an active benchmark persists a terminal run', async t => {
  const project = fixture(t);
  const saved = jobs.saveCase(project.root, {...definition(project), grader:{kind:'node', path:'slow.cjs', ref:project.fixed}});
  const request = {caseId:saved.id, mode:'compare', baseline:{projectRef:project.broken}, candidate:{projectRef:project.fixed}};
  const record = await jobs.submit(project.root, request);
  const current = () => jobs.getRun(project.root, record.id);
  await waitUntil(current, value => value.status === 'running');
  await assert.rejects(jobs.submit(project.root, request), {statusCode:409});
  await jobs.cancel(project.root, record.id);
  const cancelled = await waitUntil(current, value => !['queued', 'running'].includes(value.status));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(jobs.listRuns(project.root)[0].id, record.id);
});
