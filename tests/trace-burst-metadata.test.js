const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {start, finish} = require('../addons/godot_agent_cli/cli/src/trace-store');
const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');

test('burst metadata survives a missing dictionary and replays from a packet after raw events expire', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-burst-metadata-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');

  const env = {GDLI_HARNESS:'codex', CODEX_THREAD_ID:randomUUID(), GDLI_TRACE:'1', GDLI_TRACE_SOURCE:'development'};
  for (const [k, value] of Object.entries(env)) {
    const original = process.env[k];
    t.after(() => { if (original === undefined) delete process.env[k]; else process.env[k] = original; });
    process.env[k] = value;
  }
  const first = {model:'test-model-first', reasoning:'test-effort-first'};
  const second = {model:'test-model-second', reasoning:'test-effort-second'};
  const turns = [first, first, second, first];
  let i = 0;
  t.mock.method(require('../addons/godot_agent_cli/cli/src/trace-codex'), 'capture',
    () => ({toolCallId:'fixture-call-' + i, ...turns[i]}));
  const sample = [];
  const midnight = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  for (; i < turns.length; i++) {
    const trace = start(root, 'inspect');
    trace.event.at = new Date(midnight + i * 1000).toISOString();
    finish(trace, 0);
    sample.push({id:trace.event.id, raw:JSON.parse(fs.readFileSync(trace.file, 'utf8')), file:trace.file});
  }
  const dictionaries = path.join(path.dirname(sample[0].file), '..', '..', 'metadata');
  const [refA, sameA, refB, finalA] = sample.map(e => e.raw.metadataRef);
  assert.deepEqual([sameA, finalA], [refA, refA]);
  assert.notEqual(refA, refB);
  assert.deepEqual(fs.readdirSync(dictionaries).sort(), [refA + '.json', refB + '.json'].sort());
  assert.doesNotMatch(JSON.stringify(sample.map(e => e.raw)), /test-model-|test-effort-/);

  function invoke(...args) {
    const output = execFileSync(process.execPath, [cli, 'traces', ...args, '--json'], {cwd:root, encoding:'utf8'});
    return JSON.parse(output).data;
  }
  const [burst] = invoke('report').bursts;
  assert.deepEqual(burst.header, {harness:'codex', ...first, changes:2});

  const fileA = path.join(dictionaries, refA + '.json');
  fs.renameSync(fileA, fileA + '.bak');
  const partial = invoke('show', burst.id).bursts[0];
  assert.equal(partial.count, 4);
  assert.equal(partial.header.model, null);
  assert.deepEqual(partial.metadataRows, [{eventId:sample[2].id, ...second}, {eventId:sample[3].id}]);
  fs.renameSync(fileA + '.bak', fileA);

  const {packetId} = invoke('prepare');
  const payload = JSON.parse(fs.readFileSync(path.join(root, '.gdli/traces/reviews/packets/development/00000001.json'), 'utf8'));
  assert.deepEqual(payload.bursts[0].metadata, [
    {eventId:sample[0].id, ...first}, {eventId:sample[2].id, ...second}, {eventId:sample[3].id, ...first}
  ]);
  assert.doesNotMatch(JSON.stringify(payload.events), /test-model-|test-effort-|metadataRef|agentMetadata/);
  fs.rmSync(path.join(root, '.gdli/traces/events'), {recursive:true});
  const replay = invoke('show', burst.id, '--packet', packetId, '--rows', '1', '--offset', '2').bursts[0];
  assert.deepEqual(replay.header, burst.header);
  assert.deepEqual(replay.metadataRows, [{eventId:sample[2].id, ...second}]);
  assert.deepEqual(replay.events.map(event => event.id), [sample[2].id]);
});
