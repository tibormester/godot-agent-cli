const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkHealth, renderHealth } = require('../addons/godot_agent_cli/cli/src/trace-health');

const addon = 'addons/godot_agent_cli';
const standards = addon + '/skills/gdli-check-improvement/references/standards.md';

function fixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-health-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const project = path.join(repo, 'nested-game');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  function write(file, contents) {
    const pathname = path.join(project, file);
    fs.mkdirSync(path.dirname(pathname), { recursive: true });
    fs.writeFileSync(pathname, contents);
  }
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  write(standards, 'A maintainer principle.\n');
  write(addon + '/package.json', '{"dependencies":{"old":"1"}}\n');
  write(addon + '/cli/src/a.js', 'one\n');
  write('tests/check.js', 'one\ntwo\n');
  write('.gitignore', '.gdli/\n');
  git('add', '.');
  git('-c', 'user.name=GDLI', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'baseline');
  return { repo, project, write, git };
}

test('health measures working tree and new files without touching the index', (t) => {
  const { project, write, git } = fixture(t);
  write(addon + '/cli/src/a.js', 'one\ntwo\n');
  write('addons/game/gdli_module.gd', 'new module');
  write(addon + '/skills/example/SKILL.md', 'a\nb\n');
  write('tests/check.js', 'new\n');
  write(addon + '/package.json', '{"dependencies":{"new":"1","old":"2"},"devDependencies":{"check":"2"}}');
  write('other-game.js', 'out of scope');
  write('.gdli/events', 'excluded');
  write('tests/image.bin', Buffer.from([0, 0]));
  git('add', 'nested-game/tests/check.js');
  const index = git('diff', '--cached');
  const result = checkHealth(project);
  assert.equal(result.status, 'review');
  assert.equal(result.standards, 'unchanged');
  assert.equal(result.base, git('rev-parse', 'HEAD').trim());
  assert.deepEqual(result.groups.runtime, { files: 2, added: 2, removed: 0, unmeasured: 0 });
  assert.deepEqual(result.groups.tests, { files: 2, added: 1, removed: 2, unmeasured: 1 });
  assert.equal(result.groups.skills.added, 2);
  assert.deepEqual(result.addedDependencies, [{ file: addon + '/package.json', name: 'new' }]);
  assert.match(renderHealth(result), /New runtime dependency/);
  assert.equal(git('diff', '--cached'), index);
});

test('independent checker detects deletion of the protected standard relative to the base', (t) => {
  const { project, git } = fixture(t);
  git('rm', 'nested-game/' + standards);
  git('-c', 'user.name=GDLI', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'remove standard');
  assert.equal(checkHealth(project, 'HEAD^').status, 'blocked');
  assert.equal(checkHealth(project, 'HEAD').standards, 'unbaselined');
  assert.equal(checkHealth(project, '--help').status, 'unavailable');
});

test('health distinguishes a clean measured checkout from incomplete or absent data', (t) => {
  const { project, write } = fixture(t);
  assert.equal(checkHealth(project).status, 'measured');
  write(addon + '/package.json', '{malformed');
  assert.equal(checkHealth(project).status, 'unavailable');
  assert.equal(checkHealth(path.join(project, 'missing')).status, 'unavailable');
});

test('health measures Evolution runtime changes and requires delivery review', t => {
  const {project,write}=fixture(t);
  write('addons/gdli_evolution/worker.js','one\ntwo\n');
  const result=checkHealth(project);
  assert.equal(result.status,'review');
  assert.equal(result.groups.runtime.files,1);
  assert.equal(result.groups.runtime.added,2);
  assert.ok(result.notes.some(note=>/Evolution.*approval/.test(note)));
});
