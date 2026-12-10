const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const engine = require('../addons/godot_agent_cli/cli/benchmark/engine');
const { DEFAULT_GODOT } = require('../addons/godot_agent_cli/cli/src/launch');

function commit(cwd, message) {
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true, encoding: 'utf8' }).trim();
  git('add', '--all');
  git('-c', 'user.name=GDLI Test', '-c', 'user.email=gdli@example.test', 'commit', '--quiet', '--no-gpg-sign', '-m', message);
  return git('rev-parse', 'HEAD');
}

test('commit comparisons supply the matching checked-in GDLI build to a JSON probe', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli probe replay '));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  const root = path.join(temp, 'game');
  const addon = path.join(root, 'addons', 'godot_agent_cli');
  fs.mkdirSync(path.join(addon, 'cli', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(addon, 'core'));
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
  fs.writeFileSync(path.join(addon, 'core', 'server.gd'), 'extends Node\n');
  const command = path.join(addon, 'cli', 'bin', 'gdli.js');
  function stub(ready) {
    fs.writeFileSync(command, `if (process.argv.at(-1) === 'status') console.log(JSON.stringify({data:{ready:${ready}}}));`);
  }
  stub(false);
  const broken = commit(root, 'Old probe');
  stub(true);
  const fixed = commit(root, 'New probe');
  const definition = { id: 'probe', title: 'Ready probe', projectRef: broken, fixedRef: fixed,
    grader: { kind: 'gdli', args: ['status'], assertions: [{ path: 'data.ready', equals: true }] } };
  const plan = engine.prepareRun(root, definition, { mode: 'compare', timeout: 10 });
  assert.equal(plan.baseline.toolRef, broken);
  assert.equal(plan.candidate.toolRef, fixed);
  const result = await engine.executeRun(root, plan, { outputDir: path.join(temp, 'results') });
  assert.deepEqual(result.attempts.map(({ outcome }) => outcome), ['fail', 'pass']);
  assert.deepEqual(result.attempts.map(({ assertions }) => assertions[0].actual), [false, true]);
});

test('agent comparisons apply only the captured repair and use an independent grader', async t => {
  const engineVersion = spawnSync(DEFAULT_GODOT, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (engineVersion.status !== 0) return t.skip('a Godot executable is required');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli agent replay '));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  const root = path.join(temp, 'repository');
  const project = path.join(root, 'game');
  fs.mkdirSync(project, { recursive: true });
  const fromGit = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
  fromGit('init', '--quiet', '--template=');
  fs.writeFileSync(path.join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Benchmark Engine Test"\nrun/main_scene="res://test.tscn"\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
  fs.writeFileSync(path.join(project, 'test.tscn'), '[gd_scene format=3]\n\n[node name="Test" type="Node"]\n');
  fs.writeFileSync(path.join(project, 'state.txt'), 'broken');
  fs.writeFileSync(path.join(project, 'untouched.txt'), 'original');
  fs.writeFileSync(path.join(project, 'grade.cjs'), [
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "assert.equal(fs.readFileSync('state.txt', 'utf8'), 'fixed');",
    "assert.equal(fs.readFileSync('untouched.txt', 'utf8'), 'original');",
  ].join('\n'));
  const original = commit(root, 'Broken');
  const definition = { id: 'repair', title: 'Repair data', projectRef: original, prompt: 'Repair the state.',
    grader: { kind: 'node', path: 'grade.cjs', ref: original }, repairPaths: ['state.txt'] };
  const plan = engine.prepareRun(project, definition, { mode: 'agent', timeout: 30 });
  const outputDir = path.join(temp, 'results');
  const result = await engine.executeRun(project, plan, { outputDir, async modelRunner(command, args, cwd, env, log, errors) {
    assert.equal(command, 'codex');
    assert.match(args.at(-1), /^Repair the state\./);
    assert.equal(env.GDLI_TRACE_SOURCE, 'experiment');
    assert.equal(fs.existsSync(path.join(cwd, 'grade.cjs')), false);
    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd, encoding: 'utf8' }).trim(), '1');
    assert.equal(execFileSync('git', ['remote'], { cwd, encoding: 'utf8' }).trim(), '');
    fs.writeFileSync(path.join(cwd, 'state.txt'), 'fixed');
    fs.writeFileSync(path.join(cwd, 'untouched.txt'), 'outside repair scope');
    execFileSync('git', ['add', '--', 'untouched.txt'], { cwd, windowsHide: true });
    fs.writeFileSync(log, `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })}\n`);
    fs.writeFileSync(errors, '');
    return { code: 0, seconds: 0.02, timedOut: false };
  } });
  assert.ok(result.passed, JSON.stringify(result));
  assert.deepEqual(result.attempts.map(attempt => [attempt.side, attempt.outcome]), [['baseline', 'pass'], ['candidate', 'pass']]);
  for (const attempt of result.attempts) {
    const patch = fs.readFileSync(path.join(outputDir, attempt.artifacts.repair), 'utf8');
    assert.match(patch, /game\/state\.txt/);
    assert.doesNotMatch(patch, /untouched/);
  }
  assert.equal(fs.readFileSync(path.join(project, 'state.txt'), 'utf8'), 'broken');
  assert.equal(fromGit('status', '--porcelain'), '');
});
