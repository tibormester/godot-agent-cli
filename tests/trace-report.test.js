const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildReport, renderText, renderHtml } = require('../addons/godot_agent_cli/cli/src/trace-report');

function call(id, seconds, extra = {}) {
  return { id, at: new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString(), durationMs: 1,
    source: 'development', threadId: 'chat', verb: 'inspect', outcome: 'ok', target: 'game', ...extra };
}

test('group exact parents then nearby calls, keeping parallel or unattributed work apart', () => {
  const events = [call('a', 0, {toolCallId: 'batch'}), call('b', 2), call('c', 90, {toolCallId: 'batch'}),
    call('d', 200, {threadId: undefined}), call('e', 201, {threadId: undefined}), call('f', 202, {threadId: 'second'})];
  const r = buildReport([...events.slice().reverse(), events[0], call('smoke', 0, {source: 'test'})]);
  assert.equal(r.summary.calls, 6);
  assert.deepEqual(r.bursts.map(b => b.eventIds), [['a','c'], ['b'], ['d'], ['e'], ['f']]);
  assert.equal(r.summary.unattributed, 2);
  assert.equal(r.summary.threads, 2);
  assert.equal(buildReport(events.slice(0, 3)).bursts[0].id, r.bursts[0].id);
});

test('bounded text and JSON disclose specific older bursts and respect collapse and hide', () => {
  const events = Array.from({length: 12}, (_, i) => call('event-' + i, i * 70, {toolCallId: 'shell-' + i, rawInput: 'SECRET'}));
  const all = buildReport(events, {limit: 12});
  const [one, two, three] = all.bursts.map(b => b.id);
  const r = buildReport(events, {limit: 1, expand: [one, two, three], exclude: [two], hide: [three]});
  const flat = renderText(r);
  assert.deepEqual(r.bursts.map(b => b.id), [one, two, all.bursts.at(-1).id]);
  assert.equal(r.omitted, 8);
  assert.match(flat, /shell=shell-0/);
  assert.doesNotMatch(flat, /shell=shell-1\b|SECRET/);
  assert.equal(r.bursts[1].events, undefined);
  assert.doesNotMatch(JSON.stringify(buildReport(events)), /event-0|shell-11|SECRET|eventIds/);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  assert.throws(() => buildReport(events, {expand: ['invalid']}), /Unknown burst/);
  const details = buildReport(events, {only:[one, two], expand:[one, two], limit:1});
  assert.equal(details.summary.calls, 2);
  assert.deepEqual(details.patterns, []);
  assert.match(renderText(details), /chat=chat/);
  assert.doesNotMatch(renderText(details), new RegExp(three));
});

test('patterns count distinct known chats and only observed ordered recoveries', () => {
  const events = [];
  for (const [threadId, time] of [['first', 0], ['second', 10], ['third', 20]]) {
    events.push(call(threadId + 'e', time, {threadId, outcome: 'error', stage: 'parse', code: 'bad_flag'}),
      call(threadId + 'h', time + 1, {threadId, verb: 'help'}), call(threadId + 's', time + 2, {threadId}));
  }
  events.push(call('other', 200, {verb: 'eval', evalMode: 'file'}));
  const r = buildReport(events);
  const recovery = r.patterns.find(p => p.kind === 'recovery');
  assert.deepEqual([recovery.threadCount, recovery.burstCount, recovery.eventCount], [3, 3, 3]);
  assert.equal(buildReport(events, {focus: recovery.id}).bursts.length, 3);
  assert.deepEqual(r.summary.evalModes, {file:1});
  assert.equal(buildReport(events, {thread: 'first'}).patterns.length, 0);
});

test('HTML and agent drill-down agree and preserve escaped corrections and packet evidence', () => {
  const events = [call('event-a', 0, {code: '<script>injection</script>'}), call('event-b', 100)];
  const r = buildReport(events, {limit: 1});
  const all = buildReport(events);
  const id = all.bursts[0].id;
  const findings = [{id: 'F-1', claim: 'Factory <problem>', note:'First rationale', packetId: 'E-1', burstIds: [id], revisions: [
    {kind:'correction', note:'Expected <error>', packetId:'E-1', burstIds:[id]}]}];
  const html = renderHtml(r, findings, {packetId: 'E-1'});
  assert.ok(html.includes('href="#' + id + '"') && html.includes('id="' + id + '"'));
  assert.match(html, /Earlier bursts \(1\)/);
  assert.match(html, /Expected &lt;error&gt;/);
  assert.match(html, /First rationale/);
  assert.match(html, /correction · Expected &lt;error&gt;<\/span><\/summary>/);
  assert.doesNotMatch(html, /<script|<problem>/i);
  assert.match(renderText(buildReport(events, {expand:[id]})), /event-a/);
  assert.match(html, /event-a/);
  assert.doesNotMatch(renderHtml(r, findings, {packetId: 'E-2'}), /href="#/);
});

test('replays frozen membership after filtering and keeps weekly totals comparable', () => {
  const events = [call('a', 0), call('b', 1, {verbOrigin:'project', outcome:'error'}),
    call('c', 7 * 86400, {verb:'eval', evalMode:'file', outcome:'unknown', threadId:undefined})];
  const groups = [{id:'B-one', eventIds:['a']}, {id:'B-two', eventIds:['b']}, {id:'B-other', eventIds:['c']}];
  const report = buildReport(events, {groups, trends:true});
  assert.deepEqual(report.bursts.map(b => b.id), ['B-one','B-two','B-other']);
  assert.deepEqual(buildReport(events, {groups, thread:'chat'}).bursts.map(b => b.id), ['B-one','B-two']);
  assert.equal(report.trends[0].week, '2025-12-29');
  assert.equal(report.trends[0].errorRate, 0.5);
  assert.deepEqual(report.trends[0].verbOrigins, {project:1,unknown:1});
  assert.equal(report.trends[1].errorRate, null);
  assert.equal(report.trends[1].unattributed, 1);
  assert.match(renderText(report), /50.0% of completed/);
  assert.match(renderHtml(report), /Weekly trends/);
});

test('a 207-call smoke burst can be paged or narrowed to just its two error records', () => {
  const events = Array.from({length: 207}, (_, i) => call('smoke-' + i, i, {
    source: 'test', toolCallId: 'one-run', outcome: [53, 204].includes(i) ? 'error' : 'ok'
  }));
  const id = buildReport(events, {source: 'test'}).bursts[0].id;
  const args = {source:'test', only:[id], expand:[id], groups:[{id, eventIds: events.map(e => e.id)}]};
  const report = buildReport(events, args);
  assert.equal(report.bursts[0].eventIds.length, 207);
  assert.equal(report.bursts[0].events.length, 20);
  assert.deepEqual(report.bursts[0].eventPage, {offset:0, matched:207, nextOffset:20});
  assert.match(renderText(report), /next --offset 20/);
  assert.doesNotMatch(JSON.stringify(report), /smoke-204/);
  assert.match(renderHtml(report), /smoke-204/); // offline disclosures retain full rows
  const last = buildReport(events, {...args, offset:200, rows:20}).bursts[0];
  assert.equal(last.events.length, 7);
  assert.equal(last.eventPage.nextOffset, null);
  const errors = buildReport(events, {...args, outcome:'error', rows:1, offset:1});
  assert.deepEqual(errors.bursts[0].eventPage, {offset:1, matched:2, nextOffset:null});
  assert.equal(errors.bursts[0].events[0].at, events[204].at);
  assert.equal(errors.bursts[0].events[0].id, 'smoke-204');
  assert.equal(errors.bursts[0].events[0].toolCallId, 'one-run');
  const html = renderHtml(errors);
  assert.match(html, /2 of 207 rows match error/);
  assert.match(html, /smoke-53/);
  assert.doesNotMatch(html, /smoke-203/);
  assert.throws(() => buildReport(events, {...args, rows:0}), /Rows/);
  assert.throws(() => buildReport(events, {...args, offset:-1}), /Offset/);
  assert.throws(() => buildReport(events, {...args, outcome:'bogus'}), /outcome/);
});
