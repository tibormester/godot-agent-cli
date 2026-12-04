const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const review = require('../addons/godot_agent_cli/cli/src/trace-review');
const { aliasFor, resolveAlias } = require('../addons/godot_agent_cli/cli/src/trace-alias');
const { start, finish, setEnabled } = require('../addons/godot_agent_cli/cli/src/trace-store');
const cli = path.resolve(__dirname, '../addons/godot_agent_cli/cli/bin/gdli.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
  return root;
}
function event(threadId, overrides = {}) {
  return { id: randomUUID(), at: new Date().toISOString(), durationMs: 1, source: 'development',
    threadId, verb: 'inspect', target: 'game', outcome: 'error', stage: 'parse', code: 'bad_params', ...overrides };
}
function invoke(root, ...args) {
  const result = spawnSync(process.execPath, [cli, 'traces', ...args, '--json'], { cwd: root, encoding: 'utf8' });
  const response = JSON.parse(result.stdout);
  assert.equal(result.status, 0, JSON.stringify(response));
  return response.data;
}

test('review triggers use distinct chats and intake resumes the pending packet', t => {
  const root = fixture(t);
  const events = [event('a'), event('b'), event('c'), event('d', { source: 'test' }), event('e', { outcome: 'unknown' })];
  const due = review.evidence(root, events).due;
  assert.deepEqual([due.newCalls, due.newThreads, due.reasons], [3, 3, ['recurring error']]);
  const first = review.prepare(root, events);
  const late = event('a', { at: new Date(Date.now() - 90000).toISOString() });
  assert.equal(review.prepare(root, [...events, late]).id, first.id);
  review.finish(root, first.id);
  const second = review.prepare(root, [...events, late]);
  assert.deepEqual(second.events.map(e => e.id), [late.id]);
  review.finish(root, second.id);
  assert.equal(review.prepare(root, [...events, late]), null);
  assert.equal(review.prepare(root, events, { source: 'test' }).events[0].id, events[3].id);
});

test('frozen calls and their corrections survive raw log retention and reload through the CLI', t => {
  const root = fixture(t);
  setEnabled(root, true);
  const trace = start(root, 'inspect');
  trace.event.source = 'development';
  trace.event.toolCallId = 'fixture-shell';
  finish(trace, 0);
  const prepared = invoke(root, 'prepare');
  const packetId = prepared.packetId;
  const burstId = prepared.report.bursts[0].id;
  assert.equal(prepared.report.bursts[0].events, undefined);
  fs.rmSync(path.join(root, '.gdli/traces/events'), { recursive: true });
  const compact = invoke(root, 'report', '--packet', packetId);
  assert.equal(compact.bursts[0].id, burstId);
  const expanded = invoke(root, 'report', '--packet', packetId, '--expand', burstId);
  assert.equal(expanded.bursts[0].events[0].id, trace.event.id);
  const input = path.join(root, 'finding.json');
  fs.writeFileSync(input, JSON.stringify({ packetId, burstIds: [burstId], claim: 'Observed one inspection.' }));
  const { id } = invoke(root, 'record', '--file', input);
  assert.throws(() => review.record(root, { packetId, burstIds: ['B-missing'], claim: 'bad reference' }));
  invoke(root, 'correct', id, '--note', 'This was a baseline measurement.');
  const finding = invoke(root, 'findings', id);
  assert.equal(finding.claim, 'Observed one inspection.');
  assert.equal(finding.revisions[0].kind, 'correction');
  const summary = invoke(root, 'report', '--packet', packetId).findings[0];
  assert.equal(summary.latest, 'correction');
  assert.match(summary.update, /baseline/);
  const html = fs.readFileSync(invoke(root, 'view', '--packet', packetId).path, 'utf8');
  for (const term of [id, burstId, packetId, 'baseline measurement']) assert.ok(html.includes(term));
  invoke(root, 'finish', packetId);
  assert.equal(invoke(root, 'due').ready, false);
});

test('headless handoff survives interruption, references an outside experiment, and reopens on correction', t => {
  const root = fixture(t);
  const worktree = fixture(t);
  setEnabled(worktree, true);
  const observation = review.prepare(root, [event('original')]);
  const initial = { packetId: observation.id, burstIds: [observation.bursts[0].id], claim: 'Attempt rejected.' };
  const { id } = review.record(root, initial);
  assert.equal(invoke(root, 'next').skill, 'gdli-review-evidence');
  review.finish(root, observation.id);
  assert.equal(invoke(root, 'next').skill, 'gdli-reconcile-improvements');
  const sample = start(worktree, 'inspect');
  sample.event.source = 'experiment';
  finish(sample, 0);
  const imported = invoke(root, 'prepare', '--source', 'experiment', '--from', worktree);
  fs.rmSync(path.join(worktree, '.gdli'), { recursive: true });
  const followUp = { packetId: imported.packetId, burstIds: [imported.report.bursts[0].id] };
  review.record(root, { findingId: id, kind: 'experiment', note: 'Fresh instance succeeded.', ...followUp });
  assert.equal(invoke(root, 'show', followUp.burstIds[0], '--packet', followUp.packetId).bursts[0].events[0].id, sample.event.id);
  review.record(root, { findingId: id, kind: 'decision', note: 'Keep existing validation.' });
  assert.equal(invoke(root, 'next').skill, 'gdli-check-improvement');
  review.record(root, { findingId: id, kind: 'guardrail', verdict: 'keep', note: 'Confirmed with a fresh instance.' });
  assert.equal(invoke(root, 'next').ready, false);
  invoke(root, 'correct', id, '--note', 'Original was editor-only; recheck target.');
  assert.equal(invoke(root, 'next').skill, 'gdli-reconcile-improvements');
  assert.equal(invoke(root, 'report', '--source', 'test').findings.length, 0);
});

test('three-word aliases are stable across readers and ambiguous names require canonical IDs', () => {
  assert.equal(aliasFor('B-f5463748ca35'), 'charm-robin-broom');
  const ids = ['B-000000000363', 'B-000000001f0d'];
  assert.equal(aliasFor(ids[0]), aliasFor(ids[1]));
  assert.throws(() => resolveAlias(aliasFor(ids[0]), ids), /Ambiguous.*B-000000000363.*B-000000001f0d/);
  assert.equal(resolveAlias(ids[1], ids), ids[1]);
});

test('a finding preserves the public update between calls after the local transcript expires', t => {
  const root = fixture(t);
  const thread = randomUUID(), first = 'exec-' + randomUUID(), retry = 'exec-' + randomUUID();
  const at = Date.now();
  const p = review.prepare(root, [event(thread, {at: new Date(at).toISOString(), toolCallId: first}),
    event(thread, {at: new Date(at + 2000).toISOString(), toolCallId: retry, outcome: 'ok'})]);
  const burst = p.bursts[0].id, name = aliasFor(burst);
  const codexHome = path.join(root, 'codex-home');
  const dir = path.join(codexHome, 'archived_sessions');
  fs.mkdirSync(dir, {recursive: true});
  const rollout = path.join(dir, 'rollout-test-' + thread + '.jsonl');
  const rows = [
    ['session_meta', {id: thread}],
    ['event_msg', {type: 'task_started', turn_id: 'a'}],
    ['event_msg', {type: 'user_message', message: 'Check whether the opening scene has four units.'}],
    ['event_msg', {type: 'item_completed', item: {type: 'CommandExecution', id: first, exit_code: 1}}],
    ['response_item', {type: 'reasoning', summary: [{type: 'summary_text', text: 'Retry with the game target.'}],
      content: [{type: 'reasoning_text', text: 'PRIVATE-CONTENT'}]}],
    ['event_msg', {type: 'item_completed', item: {type: 'CommandExecution', id: retry, exit_code: 0}}],
    ['event_msg', {type: 'agent_message', phase: 'commentary', message: 'The scene has four units.'}]
  ];
  fs.writeFileSync(rollout, rows.map(([type, payload]) => JSON.stringify({type, payload, timestamp: p.at})).join('\n'));
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'traces', ...args, '--json'], {
      cwd: root, encoding: 'utf8', env: {...process.env, CODEX_HOME: codexHome}
    });
    assert.equal(result.status, 0, result.stdout);
    return JSON.parse(result.stdout).data;
  };
  const selection = ['--packet', aliasFor(p.id)];
  const compact = run('report', ...selection, '--context').bursts[0];
  assert.equal(compact.context.status, 'matched');
  assert.equal(compact.context.evidence, undefined);
  const detailed = run('show', name, ...selection, '--context').bursts[0];
  assert.equal(detailed.context.evidence.at(-1).text, 'The scene has four units.');
  assert.ok(detailed.context.evidence.some(item => item.kind === 'request' && !item.anchorEventId));
  assert.ok(detailed.context.evidence.some(item => item.kind === 'tool' && item.toolCallId === first));
  assert.equal(detailed.context.evidence.filter(item => item.text === 'Retry with the game target.').length, 1);
  assert.doesNotMatch(JSON.stringify(detailed), /PRIVATE-CONTENT/);
  const file = path.join(root, 'claim.json');
  fs.writeFileSync(file, JSON.stringify({claim: 'The requested scene was inspected.', packetId: aliasFor(p.id), burstIds: [name]}));
  const finding = run('record', '--file', file, '--context');
  fs.unlinkSync(rollout);
  assert.equal(run('show', name, ...selection, '--context').bursts[0].context.status, 'unavailable');
  const saved = run('findings', finding.alias);
  assert.deepEqual([saved.packetId, saved.burstIds[0]], [p.id, burst]);
  const savedEvidence = saved.codexContext[0].context.evidence;
  assert.equal(savedEvidence.at(-1).text, 'The scene has four units.');
  const note = savedEvidence.filter(item => item.kind === 'reasoning_summary');
  assert.deepEqual(note.map(item => [item.text, item.line]), [['Retry with the game target.', 5]]);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE-CONTENT/);
  assert.match(fs.readFileSync(run('view', ...selection).path, 'utf8'), /The scene has four units/);
  run('correct', finding.alias, '--note', 'This answered the scene check.');
  run('finish', aliasFor(p.id));
});
