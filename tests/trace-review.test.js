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
  const priorSource = process.env.GDLI_TRACE_SOURCE;
  let sample;
  try {
    process.env.GDLI_TRACE_SOURCE = 'experiment';
    sample = start(worktree, 'inspect');
  } finally {
    if (priorSource === undefined) delete process.env.GDLI_TRACE_SOURCE;
    else process.env.GDLI_TRACE_SOURCE = priorSource;
  }
  finish(sample, 0);
  const imported = invoke(root, 'prepare', '--source', 'experiment', '--from', worktree);
  fs.rmSync(path.join(worktree, '.gdli'), { recursive: true });
  const followUp = { packetId: imported.packetId, burstIds: [imported.report.bursts[0].id] };
  review.record(root, { findingId: id, kind: 'experiment', note: 'Fresh instance succeeded.', ...followUp });
  assert.equal(invoke(root, 'show', followUp.burstIds[0], '--packet', followUp.packetId).bursts[0].events[0].id, sample.event.id);
  review.record(root, { findingId: id, kind: 'decision', disposition: 'accept', expectedRevision: 1, note: 'Keep existing validation.' });
  assert.equal(invoke(root, 'next').skill, 'gdli-check-improvement');
  review.record(root, { findingId: id, kind: 'guardrail', verdict: 'keep', expectedRevision: 2, note: 'Confirmed with a fresh instance.' });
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

test('packet removal, corruption and repair leave other citations and new slots usable', t => {
  const root = fixture(t);
  const dir = path.join(root, '.gdli/traces/reviews');
  const file = n => path.join(dir, 'packets/development', String(n).padStart(8, '0') + '.json');
  const calls = [event('a'), event('b'), event('c')];
  const packets = calls.map(call => {
    const packet = review.prepare(root, [call]);
    review.finish(root, packet.id);
    return packet;
  });
  const {id} = review.record(root, {packetId: packets[0].id, burstIds: [packets[0].bursts[0].id], claim: 'Legacy claim'});
  const first = path.join(dir, 'findings', id, '00000000.json');
  const legacy = JSON.parse(fs.readFileSync(first));
  delete legacy.source;
  fs.writeFileSync(first, JSON.stringify(legacy));
  const third = fs.readFileSync(file(3), 'utf8');
  fs.unlinkSync(file(1));
  fs.writeFileSync(file(2), '{damaged');
  assert.equal(invoke(root, 'report', '--source', 'development').findings.length, 0);
  assert.equal(review.nextJob(root, []).ready, false);
  assert.throws(() => review.packetById(root, packets[1].id), /Unknown evidence packet/);
  assert.equal(review.finding(root, id).claim, 'Legacy claim');
  const fourth = review.prepare(root, calls);
  assert.deepEqual(fourth.events.map(e => e.id), calls.slice(0, 2).map(e => e.id));
  assert.equal(fs.readFileSync(file(3), 'utf8'), third);
  assert.equal(JSON.parse(fs.readFileSync(file(4))).id, fourth.id);
  fs.writeFileSync(file(2), JSON.stringify(packets[1]));
  assert.equal(review.packetById(root, packets[1].id).events[0].id, calls[1].id);
  assert.ok(require('../addons/godot_agent_cli/cli/src/trace-diagnostics').issues(root).some(item => item.operation === 'read-packet'));
});

test('warm packet pages and due checks skip payloads, direct lookup opens only the selected packet', t => {
  const root = fixture(t);
  const calls = Array.from({length: 8}, (_, i) => event('t' + i));
  const packets = calls.map(call => {
    const packet = review.prepare(root, [call]);
    review.finish(root, packet.id);
    return packet;
  });
  review.evidence(root, calls);
  const readFile = fs.readFileSync;
  const reads = [];
  fs.readFileSync = function(file, ...rest) {
    if (String(file).includes(path.join('reviews', 'packets') + path.sep)) reads.push(file);
    return readFile.call(fs, file, ...rest);
  };
  try {
    const all = review.packetSummaries(root, {limit: 8});
    const page = review.packetSummaries(root, {limit: 2, offset: 2});
    assert.deepEqual(page, all.slice(2, 4));
    assert.equal(review.evidence(root, []).due.ready, false);
    assert.equal(review.evidence(root, calls).due.newCalls, 0);
    assert.equal(reads.length, 0);
    assert.equal(review.packetById(root, aliasFor(packets[3].id)).id, packets[3].id);
    assert.equal(reads.length, 1);
  } finally { fs.readFileSync = readFile; }
  assert.deepEqual(invoke(root, 'packets', '--offset', '2', '--limit', '2'), review.packetSummaries(root, {limit: 2, offset: 2}));
  const cacheDir = path.join(root, '.gdli/traces/cache/reviews');
  for (const name of fs.readdirSync(cacheDir)) fs.writeFileSync(path.join(cacheDir, name), '{damaged');
  assert.equal(review.evidence(root, calls).due.newCalls, 0);
  assert.equal(review.packetById(root, packets[3].id).id, packets[3].id);
});

test('guardrails require an explicit verdict and legacy verdictless histories reopen the checker', t => {
  const root = fixture(t);
  const packet = review.prepare(root, [event('a')]);
  review.finish(root, packet.id);
  const {id} = review.record(root, {packetId: packet.id, burstIds: [packet.bursts[0].id], claim: 'Inspect a retry'});
  const input = {findingId: id, kind: 'guardrail', note: 'Needs more work'};
  assert.throws(() => review.record(root, input), /verdict is required/);
  assert.throws(() => review.record(root, {...input, verdict: 'maybe'}), /verdict/);
  assert.throws(() => review.record(root, {...input, kind: 'decision', verdict: 'reject'}), /verdict/);
  const decision = {findingId:id, kind:'decision', note:'Check candidate'};
  assert.throws(() => review.record(root, decision), /disposition/);
  review.record(root, {...decision, disposition:'accept', expectedRevision:0});
  assert.throws(() => review.record(root, {...input, verdict:'keep'}), /expectedRevision/);
  review.record(root, {...input, verdict: 'keep', expectedRevision:1});
  assert.equal(review.nextJob(root, []).ready, false);
  const folder = path.join(root, '.gdli/traces/reviews/findings', id);
  const revision = n => path.join(folder, String(n).padStart(8, '0') + '.json');
  const guardrail = JSON.parse(fs.readFileSync(revision(2)));
  delete guardrail.verdict;
  delete guardrail.expectedRevision;
  fs.writeFileSync(revision(2), JSON.stringify(guardrail));
  assert.equal(review.nextJob(root, []).skill, 'gdli-check-improvement');
  review.record(root, {...input, verdict: 'simplify', expectedRevision:2});
  assert.equal(review.nextJob(root, []).skill, 'gdli-reconcile-improvements');
  fs.unlinkSync(revision(1));
  fs.writeFileSync(revision(4), '{unreadable');
  assert.throws(() => review.record(root, {...input, verdict: 'reject', expectedRevision:4}), /incomplete/);
  assert.equal(review.record(root, {findingId:id, kind:'correction', note:'Repair requested'}).revision, 5);
  assert.equal(fs.readFileSync(revision(4), 'utf8'), '{unreadable');
  assert.equal(review.finding(root, id).warnings.length, 2);
  assert.equal(review.nextJob(root, []).ready, false);
});

test('the checker acts on the assigned finding revision and only accepted decisions request a candidate check', t => {
  const root = fixture(t);
  const packet = review.prepare(root, [event('a')]);
  review.finish(root, packet.id);
  const {id} = review.record(root, {packetId:packet.id, burstIds:[packet.bursts[0].id], claim:'Retry reduction'});
  const writeDecision = (disposition, expectedRevision) => review.record(root,
    {findingId:id, kind:'decision', disposition, expectedRevision, note:'Reconciled the finding.'});
  for (const disposition of ['reject','merge','defer']) {
    const job = invoke(root, 'next');
    assert.equal(job.skill, 'gdli-reconcile-improvements');
    writeDecision(disposition, job.expectedRevision);
    assert.equal(invoke(root, 'next').ready, false);
    invoke(root, 'correct', id, '--note', 'Additional evidence arrived.');
  }
  const before = invoke(root, 'findings', id);
  writeDecision('accept', before.revision);
  const job = invoke(root, 'next');
  assert.equal(job.skill, 'gdli-check-improvement');
  assert.match(job.prompt, new RegExp('"expectedRevision": ' + job.expectedRevision));
  invoke(root, 'correct', id, '--note', 'The experiment used the wrong target.');
  const verdict = {findingId:id, kind:'guardrail', verdict:'keep', note:'Approved.'};
  assert.throws(() => review.record(root, {...verdict, expectedRevision:job.expectedRevision}), /Finding changed/);
  const current = invoke(root, 'findings', id);
  assert.throws(() => review.record(root, {...verdict, expectedRevision:current.revision}), /no candidate/);
  assert.equal(invoke(root, 'next').skill, 'gdli-reconcile-improvements');
  // A pre-disposition decision still receives a checker; no guess is made from prose.
  const legacy = writeDecision('accept', current.revision);
  const file = path.join(root,'.gdli/traces/reviews/findings',id,String(legacy.revision).padStart(8,'0') + '.json');
  const old = JSON.parse(fs.readFileSync(file,'utf8'));
  delete old.disposition;
  delete old.expectedRevision;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(invoke(root, 'next').skill, 'gdli-check-improvement');
});

test('an interrupted or edited completion receipt is recoverable without overwriting evidence', t => {
  const root = fixture(t);
  const packet = review.prepare(root, [event('a')]);
  const receipt = review.finish(root, packet.id);
  const file = path.join(root, '.gdli/traces/reviews/finished', packet.id + '.json');
  fs.writeFileSync(file, 'invalid receipt');
  assert.equal(review.evidence(root, []).due.pendingPacket, packet.id);
  assert.throws(() => review.finish(root, packet.id), /Repair or move/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'invalid receipt');
  fs.writeFileSync(file, JSON.stringify(receipt));
  assert.equal(review.evidence(root, []).due.ready, false);
});

test('standalone usage can reach the volume gate without any attributed chat', t => {
  const root = fixture(t);
  const calls = [event(undefined, {outcome: 'ok'}), event(undefined, {outcome: 'ok', at: new Date(Date.now() + 120000).toISOString()})];
  const due = review.evidence(root, calls, {minBursts: 2}).due;
  assert.equal(due.newThreads, 0);
  assert.deepEqual(due.reasons, ['new activity']);
  const chats = ['one', 'two', 'three'].map(thread => event(thread, {outcome: 'ok'}));
  assert.equal(review.evidence(root, [...calls, chats[0]], {minBursts: 2}).due.ready, true);
  assert.equal(review.evidence(root, [...calls, ...chats], {minBursts: 4}).due.ready, false);
  assert.equal(review.evidence(root, [...calls, ...chats], {minBursts: 3}).due.ready, true);
});

test('non-directory archive paths isolate failures and preserve the original files', t => {
  const root = fixture(t);
  const dir = path.join(root, '.gdli/traces/reviews');
  const p = review.prepare(root, [event('a')]);
  review.finish(root, p.id);
  const {id} = review.record(root, {packetId: p.id, burstIds: [p.bursts[0].id], claim: 'Keep me'});
  for (const member of ['packets/test', 'findings/' + id, 'findings', 'finished']) {
    const file = path.join(dir, member), backup = file + '.backup';
    const existed = fs.existsSync(file);
    if (existed) fs.renameSync(file, backup);
    fs.writeFileSync(file, 'user file');
    try {
      assert.ok(review.packetSummaries(root).some(summary => summary.id === p.id));
      assert.equal(review.packetById(root, p.id).id, p.id);
      assert.equal(invoke(root, 'report', '--source', 'development').summary.calls, 0);
      if (member === 'packets/test') {
        assert.throws(() => review.prepare(root, [event('t', {source: 'test'})], {source: 'test'}), /Cannot enumerate archive/);
      }
      if (member === 'finished') assert.equal(review.evidence(root, []).due.pendingPacket, p.id);
      assert.equal(fs.readFileSync(file, 'utf8'), 'user file');
    } finally {
      fs.unlinkSync(file);
      if (existed) fs.renameSync(backup, file);
    }
  }
  const ops = require('../addons/godot_agent_cli/cli/src/trace-diagnostics').issues(root).map(item => item.operation);
  for (const op of ['read-finding', 'read-packet', 'read-receipt']) assert.ok(ops.includes(op), op);
});

test('finding pages read selected histories and match citations added by later experiments', t => {
  const root = fixture(t);
  const packet = source => {
    const p = review.prepare(root, [event('case', {source})], {source});
    review.finish(root, p.id);
    return p;
  };
  const original = packet('development'), experiment = packet('experiment'), testPacket = packet('test');
  const recorded = [original, original, testPacket].map((p, i) =>
    review.record(root, {packetId: p.id, burstIds: [p.bursts[0].id], claim: 'Finding ' + i}));
  review.record(root, {findingId: recorded[0].id, kind: 'experiment', packetId: experiment.id,
    burstIds: [experiment.bursts[0].id], note: 'Independent observation'});
  const expected = review.findings(root, {source: 'development'}).map(f => f.id);
  assert.equal(expected.length, 2);
  assert.deepEqual(review.findings(root, {packetId: experiment.id}).map(f => f.id), [recorded[0].id]);
  assert.deepEqual(review.findings(root, {source: 'test'}).map(f => f.id), [recorded[2].id]);
  const readFile = fs.readFileSync, opened = new Set();
  fs.readFileSync = function(file, ...args) {
    if (String(file).includes(path.join('reviews', 'findings') + path.sep)) opened.add(path.basename(path.dirname(file)));
    return readFile.call(fs, file, ...args);
  };
  try {
    review.nextJob(root, [], {source: 'development'});
    assert.equal(opened.size, 0);
    assert.deepEqual(review.findings(root, {source: 'development', offset: 1, limit: 1}).map(f => f.id), expected.slice(1));
    assert.deepEqual([...opened], expected.slice(1));
  } finally { fs.readFileSync = readFile; }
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
  const savedEvidence = saved.transcriptContext[0].context.evidence;
  assert.equal(savedEvidence.at(-1).text, 'The scene has four units.');
  const note = savedEvidence.filter(item => item.kind === 'reasoning_summary');
  assert.deepEqual(note.map(item => [item.text, item.line]), [['Retry with the game target.', 5]]);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE-CONTENT/);
  assert.match(fs.readFileSync(run('view', ...selection).path, 'utf8'), /The scene has four units/);
  run('correct', finding.alias, '--note', 'This answered the scene check.');
  run('finish', aliasFor(p.id));
});
