const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {readReportEvents} = require('../addons/godot_agent_cli/cli/src/trace-store');
const {buildReport, renderHtml} = require('../addons/godot_agent_cli/cli/src/trace-report');
const {issues} = require('../addons/godot_agent_cli/cli/src/trace-diagnostics');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-index-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const day = new Date().toISOString().slice(0, 10);
  function write(source, i, legacy = false) {
    const at = day + 'T01:00:00.' + String(i).padStart(3, '0') + 'Z';
    const dir = path.join(root, '.gdli', 'traces', 'events', day, ...(legacy ? [] : [source, '01']));
    fs.mkdirSync(dir, {recursive: true});
    const row = {id: randomUUID(), at, source, threadId: 'session', toolCallId: 'shell', target: 'game', unknownField: 'unexpected-private-field',
      verb: 'inspect', command: 'gdli inspect item-' + i, outcome: 'ok', durationMs: 0};
    const file = path.join(dir, row.id + '.json');
    fs.writeFileSync(file, JSON.stringify(row));
    return {row, file, dir};
  }
  return {root, write};
}

test('the 50 visible rows are the only payloads opened on a warm query across mixed sources', t => {
  const {root, write} = fixture(t);
  let bucket;
  for (let i = 0; i < 140; i++) bucket = write('development', i).dir;
  for (let i = 0; i < 70; i++) write('test', i);
  const cold = {};
  readReportEvents(root, {source: 'development', metrics: cold});
  assert.equal(cold.bucketsRead, 1);
  assert.equal(cold.eventFilesRead, 140);
  const index = fs.readFileSync(path.join(bucket, '.index', 'summary-v1.json'), 'utf8');
  assert.doesNotMatch(index, /gdli inspect item-|unexpected-private-field/);
  const metrics = {};
  const metadata = readReportEvents(root, {source: 'development', metrics});
  const report = buildReport(metadata, {limit: 1, rows: 50, offset: 50});
  assert.equal(metrics.indexHits, 1);
  assert.equal(metrics.eventFilesRead || 0, 0);
  const html = renderHtml(report);
  assert.equal(metrics.eventFilesRead, 50);
  assert.match(html, /item-50<\/code>/);
  assert.match(html, /item-99<\/code>/);
  assert.doesNotMatch(html, /item-49<\/code>|item-100<\/code>/);
  assert.match(html, /--rows 50 --offset 100/);
});

test('legacy edits, atomic completion, corrupt events and rebuildable caches preserve valid evidence', t => {
  const {root, write} = fixture(t);
  const legacy = write('development', 20, true);
  const current = write('development', 3);
  current.row.outcome = 'unknown';
  fs.writeFileSync(current.file, JSON.stringify(current.row));
  assert.deepEqual(readReportEvents(root).map(e => e.outcome), ['unknown', 'ok']);

  legacy.row.outcome = 'error';
  fs.writeFileSync(legacy.file, JSON.stringify(legacy.row));
  current.row.outcome = 'ok';
  fs.writeFileSync(current.file + '.tmp', JSON.stringify(current.row));
  fs.renameSync(current.file + '.tmp', current.file);
  assert.deepEqual(readReportEvents(root).map(e => e.outcome), ['ok', 'error']);
  const bad = path.join(current.dir, randomUUID() + '.json');
  fs.writeFileSync(bad, '{');
  fs.writeFileSync(path.join(current.dir, '.index', 'summary-v1.json'), 'not an index');
  assert.deepEqual(readReportEvents(root).map(e => e.outcome), ['ok', 'error']);
  assert.ok(issues(root).some(e => e.operation === 'read-event' && e.file === path.relative(root, bad).split(path.sep).join('/')));
  fs.writeFileSync(bad, JSON.stringify({...current.row, id: path.basename(bad, '.json')}));
  assert.equal(readReportEvents(root).length, 3);
  fs.rmSync(bad);
  fs.rmSync(legacy.file);
  assert.deepEqual(readReportEvents(root).map(e => e.id), [current.row.id]);
  current.row.outcome = 'error';
  fs.writeFileSync(current.file, JSON.stringify(current.row));
  assert.equal(readReportEvents(root, {reindex: true})[0].outcome, 'error');
});

test('mixed legacy and hourly events filter by source and thread, order ties by ID and isolate the rolling window', t => {
  const {root, write} = fixture(t);
  const a = write('development', 2, true), b = write('development', 2), c = write('development', 1);
  const d = write('development', 5), e = write('experiment', 4);
  d.row.threadId = 'other';
  fs.writeFileSync(d.file, JSON.stringify(d.row));
  const expired = path.join(root, '.gdli', 'traces', 'events', '1999-01-01');
  fs.mkdirSync(expired, {recursive: true});
  fs.writeFileSync(path.join(expired, randomUUID() + '.json'), '{');
  const options = {source: 'development', thread: 'session'};
  const want = [c.row.id, ...[a.row.id, b.row.id].sort()];
  assert.deepEqual(readReportEvents(root, options).map(e => e.id), want);
  assert.deepEqual(readReportEvents(root, options).map(e => e.id), want);
  assert.equal(readReportEvents(root, {source: 'all'}).at(-2).id, e.row.id);
  assert.deepEqual(issues(root), []);
});

test('HTML can export and page a selected older burst without opening the latest burst', t => {
  const {root, write} = fixture(t);
  fs.writeFileSync(path.join(root, 'project.godot'), '');
  for (let i = 0; i < 5; i++) write('development', i);
  const latest = write('development', 99);
  latest.row.threadId = 'other';
  fs.writeFileSync(latest.file, JSON.stringify(latest.row));
  const old = buildReport(readReportEvents(root)).bursts[0];
  const cli = require.resolve('../addons/godot_agent_cli/cli/bin/gdli');
  const text = execFileSync(process.execPath, [cli, 'traces', 'view', '--only', old.alias, '--rows', '1',
    '--offset', '3', '--profile', '--json'], {cwd: root, encoding: 'utf8'});
  const {data} = JSON.parse(text);
  assert.equal(data.profile.eventFilesRead, 1);
  const html = fs.readFileSync(data.path, 'utf8');
  assert.match(html, /item-3<\/code>/);
  assert.doesNotMatch(html, /item-2<\/code>|item-4<\/code>|item-99<\/code>/);
  assert.ok(html.includes('gdli traces view --only ' + old.alias + ' --source development --rows 1 --offset 4'));
});
