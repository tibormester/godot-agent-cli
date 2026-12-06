const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {createQueries} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-query');
const {prepare} = require('../addons/godot_agent_cli/cli/src/trace-review');
const {readReportEvents} = require('../addons/godot_agent_cli/cli/src/trace-store');
const {EVENT} = require('../addons/godot_agent_cli/cli/src/trace-index');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-dashboard-query-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const base = Date.now() - 60 * 60 * 1000;
  // The "from" filter now parses a bare date as local midnight, not the UTC calendar day.
  const local = new Date(base);
  const day = local.getFullYear() + '-' + String(local.getMonth() + 1).padStart(2, '0') + '-' + String(local.getDate()).padStart(2, '0');
  function write(source, i, values = {}) {
    const row = {id:randomUUID(), at:new Date(base + i * 1000).toISOString(),
      source, harness:'human', gdliSession:'default', target:'game', verb:'inspect',
      outcome:'ok', durationMs:10, command:'gdli inspect command-' + i, ...values};
    const dir = path.join(root, '.gdli', 'traces', 'events', row.at.slice(0, 10), source, row.at.slice(11, 13));
    fs.mkdirSync(dir, {recursive:true});
    const file = path.join(dir, row.id + '.json');
    fs.writeFileSync(file, JSON.stringify(row));
    return {row,file};
  }
  return {write,root,day};
}

test('dashboard pages a warm burst, retains ordering across writes, and scopes argument reads', async t => {
  const {root,day,write} = fixture(t);
  for (let i = 1; i <= 251; i++) write('test', i, {outcome:i === 8 || i === 250 ? 'error' : 'ok'});
  write('review', 10);
  const q = createQueries(root);
  const overview = q.overview();
  const selection = q.list({harness:'human',outcome:'error'});
  assert.equal(overview.calls, 251);
  assert.equal(overview.total, 1);
  assert.equal(overview.errors, 2);
  assert.equal(overview.errorBurst, selection.bursts[0].id);
  assert.equal(selection.matched, 1);
  assert.equal(q.list({harness:'pi'}).matched, 0);
  const {id,alias} = selection.bursts[0];
  const opts = {burst:id,rows:50};
  const bin = fs.readFileSync;
  const opened = [];
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(root) && EVENT.test(path.basename(file))) opened.push(file);
    return bin(file, ...args);
  });
  const first = await q.detail(opts);
  assert.equal(opened.length, 50);
  assert.equal(first.burst.events[0].command,'gdli inspect command-1');
  // Publications before the current page must not shift the page the user follows.
  write('test', 0, {toolCallId:'unrelated',threadId:'other'});
  write('test', 252);
  for (let offset = 50; offset <= 250; offset += 50) {
    opened.length = 0;
    const page = await q.detail({...opts,version:first.version,offset});
    assert.equal(page.version, first.version);
    assert.equal(page.matched, 251);
    assert.equal(opened.length, Math.min(50, 251 - offset));
    assert.equal(page.burst.events[0].command, 'gdli inspect command-' + (offset + 1));
  }
  const changed = await q.detail({...opts,burst:alias,context:true,outcome:'error'});
  assert.notEqual(changed.version, first.version);
  assert.equal(changed.burst.context.status,'unavailable');
  assert.equal(changed.matched,2);
  assert.equal(changed.burst.count,252);
  assert.deepEqual(changed.burst.events.map(e => e.command),['gdli inspect command-8','gdli inspect command-250']);
  assert.equal(q.list({from:day}).matched,2);
  assert.equal(selection.bursts[0].context,undefined);
  assert.equal(first.burst.events.length,50);
});

test('the overview links to the unique failing burst outside the recent list', t => {
  const {root,write} = fixture(t);
  write('test', 0, {outcome:'error'});
  for (let i = 1; i <= 9; i++) write('test', i, {gdliSession:'play-' + i});
  const q = createQueries(root);
  const initial = q.overview();
  assert.equal(initial.errorBurst, q.list({outcome:'error'}).bursts[0].id);
  assert.ok(!initial.recent.some(b => b.id === initial.errorBurst));
  const {file} = write('test', 10, {outcome:'error', gdliSession:'another-failure'});
  // Windows can assign the same directory timestamp to two fixture writes within one clock tick.
  const stamp = Date.now() / 1000;
  fs.utimesSync(path.dirname(file), stamp, stamp + 1);
  assert.equal(q.overview().errorBurst, undefined);
});

test('advanced filters intersect duration, target, command branch and outcome before paging', async t => {
  const {root,write} = fixture(t);
  const rows = [
    ['cns combat inspect', 'game', 25, 'ok'],
    ['cns combat cast', 'editor', 50, 'ok'],
    ['cns combat inspect', 'auto', 35, 'ok'],
    ['cns combat cast', 'game', 51, 'ok'],
    ['cns combat-log', 'game', 30, 'ok'],
    ['cns factory inspect', 'game', 30, 'ok'],
    ['cns combat', 'editor', 30, 'error'],
    ['cns combat inspect', 'editor', 0, 'unknown'],
    ['cns combat inspect', 'editor', 0, 'ok'],
    ['status', 'auto', 10, 'ok'],
  ].map(([verb,target,durationMs,outcome], i) => write('development', i, {verb,target,durationMs,outcome}));
  const packet = prepare(root, readReportEvents(root), {source:'development'});
  const q = createQueries(root);
  const burst = q.list().bursts[0].id;
  const {id:packetBurst} = q.list({packet:packet.id}).bursts[0];
  const opened = [];
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(root) && EVENT.test(path.basename(file))) opened.push(file);
    return read(file, ...args);
  });
  const filters = {burst,minDurationMs:'25',maxDurationMs:'50',target:['game','editor'],command:'cns combat',rows:1};
  const first = await q.detail(filters);
  assert.equal(first.matched, 3);
  assert.equal(first.burst.count, 10);
  assert.deepEqual(opened.splice(0), [rows[0].file]);
  const second = await q.detail({...filters, offset:1, version:first.version});
  assert.equal(second.burst.events[0].id, rows[1].row.id);
  assert.deepEqual(opened.splice(0), [rows[1].file]);
  const errors = await q.detail({...filters, outcome:'error'});
  assert.equal(errors.burst.events[0].id, rows[6].row.id);
  assert.equal(errors.matched, 1);
  const exact = await q.detail({burst, command:'cns combat inspect', maxDurationMs:0});
  assert.deepEqual(exact.burst.events.map(e => e.id), [rows[8].row.id]);
  assert.equal((await q.detail({burst, command:'cns'})).matched, 9);
  const combined = await q.detail({burst, command:['cns combat', 'cns factory'], excludeCommand:['cns combat inspect']});
  assert.deepEqual(combined.burst.events.map(e => e.id), [1,3,5,6].map(i => rows[i].row.id));
  const overrides = await q.detail({burst, command:['cns', 'cns combat inspect'], excludeCommand:['cns combat']});
  assert.deepEqual(overrides.burst.events.map(e => e.id), [0,2,4,5,7,8].map(i => rows[i].row.id));
  const frozen = await q.detail({...filters, packet:packet.id, burst:packetBurst, rows:50});
  assert.deepEqual(frozen.burst.events.map(e => e.id), [0,1,6].map(i => rows[i].row.id));
  await assert.rejects(q.detail({...filters,minDurationMs:'50.1'}), /Minimum duration must be at most/);
  await assert.rejects(q.detail({...filters,maxDurationMs:'NaN'}), /Maximum duration must be a nonnegative number/);
});

test('explicit refresh rebuilds in-place edits and frozen packet browsing retains distinct membership', async t => {
  const {root,write} = fixture(t);
  const {row,file} = write('development',1);
  const q = createQueries(root);
  const packet = prepare(root,readReportEvents(root),{source:'development'});
  const frozen = q.list({packet:packet.id});
  assert.equal(frozen.packet.calls,1);
  const id = frozen.bursts[0].id;
  const first = await q.detail({packet:packet.id,burst:id});
  assert.equal(first.burst.events[0].outcome,'ok');
  q.overview();
  row.outcome = 'error';
  fs.writeFileSync(file,JSON.stringify(row));
  assert.equal(q.list({outcome:'error',refresh:true}).matched,1);
  assert.equal(q.list({packet:packet.id,outcome:'error'}).matched,0);
  fs.unlinkSync(file);
  assert.equal(q.list().matched,0);
  assert.equal((await q.detail({packet:packet.id,burst:id})).burst.events[0].outcome,'ok');
  // Mutate the frozen artifact in its existing slot; the next unpinned read revalidates it.
  const slot = path.join(root,'.gdli/traces/reviews/packets/development/00000001.json');
  const changed = JSON.parse(fs.readFileSync(slot,'utf8'));
  changed.events[0].outcome = 'error';
  fs.writeFileSync(slot,JSON.stringify(changed));
  assert.equal(q.list({packet:packet.id,outcome:'error'}).matched,1);
  assert.equal((await q.detail({packet:packet.id,burst:id,version:first.version})).burst.events[0].outcome,'ok');
  await assert.rejects(q.detail({burst:id}),/Unknown burst/);
  assert.throws(() => q.list({from:'2025-02-30'}),/date and time/);
  assert.throws(() => q.list({rows:500}),/Page size/);
});

test('rolling dates, minute boundaries and chronological navigation respect the review opt-in', async t => {
  const {root,write} = fixture(t);
  const older = write('development', -25 * 60 * 60).row;
  write('development', 1);
  write('development', 2, {reviewActivity:true});
  write('review', 3);
  write('experiment', 4);
  const q = createQueries(root);
  const listed = q.list();
  assert.equal(listed.matched, 2);
  assert.equal(q.list({includeReview:true}).matched, 4);
  // The "from" filter parses a bare date as local midnight, not the UTC calendar day.
  const olderLocal = new Date(Date.parse(older.at));
  const olderDay = olderLocal.getFullYear() + '-' + String(olderLocal.getMonth() + 1).padStart(2, '0') + '-' + String(olderLocal.getDate()).padStart(2, '0');
  assert.equal(q.list({from:olderDay}).matched, 3);
  const [next, previous] = listed.bursts;
  const page = await q.detail({burst:next.id});
  assert.equal(page.previousBurst, previous.id);
  assert.equal(page.nextBurst, undefined);
  const reviewed = q.list({includeReview:true}).bursts.find(b => b.reviewActivity);
  await assert.rejects(q.detail({burst:reviewed.id}), /Unknown burst/);
  assert.equal((await q.detail({burst:reviewed.id,includeReview:true})).burst.reviewActivity, true);
  assert.equal(prepare(root, readReportEvents(root), {}).events.length, 2);

  const {range, matches} = require('../addons/godot_agent_cli/cli/dashboard/dashboard-time');
  const now = Date.parse('2027-01-01T00:05:00Z');
  // "Dec 31, 23:58" etc. have no explicit zone, so they resolve in this process's local time.
  assert.deepEqual(range('Dec 31, 23:58', 'Jan 1, 00:01', now), {
    start:new Date(2026, 11, 31, 23, 58).getTime(), through:new Date(2027, 0, 1, 0, 1, 59, 999).getTime()
  });
  // A bare "from" (local) and a literal-Z "to" (UTC) are different zones, so keep them days apart
  // to stay ordered regardless of this machine's offset.
  const explicit = range('12/03 00:00 2025', '2025-12-10T19:00Z', now);
  assert.equal(matches(explicit.through, explicit.through, explicit), true);
  assert.equal(matches(explicit.through + 1, explicit.through + 1, explicit), false);
  assert.equal(matches(explicit.start - 1000, explicit.start, explicit), true);
});
