const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildReport, renderText, renderHtml, reportBursts } = require('../addons/godot_agent_cli/cli/src/trace-report');
const { aliasFor } = require('../addons/godot_agent_cli/cli/src/trace-alias');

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
  const events = Array.from({length: 12}, (_, i) => call('event-' + i, i * 70, {
    toolCallId: 'shell-' + i, rawInput: 'SECRET', command: 'gdli inspect --node node-' + i
  }));
  const all = buildReport(events, {limit: 12});
  const [one, two, three] = all.bursts.map(b => b.id);
  const r = buildReport(events, {limit: 1, expand: [aliasFor(one), two, three], exclude: [aliasFor(two)], hide: [aliasFor(three)]});
  const flat = renderText(r);
  assert.deepEqual(r.bursts.map(b => b.id), [one, two, all.bursts.at(-1).id]);
  assert.equal(r.omitted, 8);
  assert.match(flat, /gdli inspect --node node-0/);
  assert.doesNotMatch(flat, /node-1\b|shell-|SECRET/);
  assert.equal(r.bursts[1].events, undefined);
  assert.doesNotMatch(JSON.stringify(buildReport(events)), /event-0|shell-11|SECRET|eventIds/);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  assert.throws(() => buildReport(events, {expand: ['invalid']}), /Unknown burst/);
  const details = buildReport(events, {only:[one, two], expand:[one, two], limit:1});
  assert.equal(details.summary.calls, 2);
  assert.deepEqual(details.patterns, []);
  assert.ok(renderText(details).includes('chat=' + aliasFor('chat')));
  assert.ok(!renderText(details).includes(aliasFor(three)));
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
  assert.equal(buildReport(events, {focus: recovery.alias}).bursts.length, 3);
  assert.deepEqual(r.summary.evalModes, {file:1});
  assert.equal(buildReport(events, {thread: 'first'}).patterns.length, 0);
});

test('HTML and agent drill-down agree and preserve escaped corrections and packet evidence', () => {
  const events = [call('event-a', 0, {outcome: 'error', code: '<script>injection</script>'}), call('event-b', 100)];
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
  assert.match(renderText(buildReport(events, {expand:[id]})), /inspect · arguments unavailable/);
  assert.match(html, /Arguments are unavailable/);
  assert.doesNotMatch(html, /event-a/);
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
    source: 'test', toolCallId: 'one-run', command:'gdli inspect --node unit-' + i, outcome: [53, 204].includes(i) ? 'error' : 'ok'
  }));
  const id = buildReport(events, {source: 'test'}).bursts[0].id;
  const args = {source:'test', only:[id], expand:[id], groups:[{id, eventIds: events.map(e => e.id)}]};
  const report = buildReport(events, args);
  assert.equal(report.bursts[0].eventIds.length, 207);
  assert.equal(report.bursts[0].events.length, 20);
  assert.deepEqual(report.bursts[0].eventPage, {offset:0, matched:207, nextOffset:20});
  assert.match(renderText(report), /next --offset 20/);
  assert.doesNotMatch(JSON.stringify(report), /smoke-204/);
  assert.match(renderHtml(report), /gdli inspect --node unit-204/); // offline disclosures retain full rows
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
  assert.match(html, /gdli inspect --node unit-53/);
  assert.doesNotMatch(html, /unit-203|smoke-53/);
  assert.throws(() => buildReport(events, {...args, rows:0}), /Rows/);
  assert.throws(() => buildReport(events, {...args, offset:-1}), /Offset/);
  assert.throws(() => buildReport(events, {...args, outcome:'bogus'}), /outcome/);
});

test('command rows use burst-relative times, duration bands and expandable escaped arguments', () => {
  const command = 'gdli eval --code "' + 'unsafe<tag> '.repeat(16) + 'THE-END"';
  const events = [call('first', 0, {durationMs:9, target:'game', intent:'Check travel time'}),
    call('second', .019, {durationMs:10, target:'editor', intent:'Check travel time'}),
    call('third', 61.234, {durationMs:100, target:'both', intent:'Check return time'}),
    call('last', 3601, {durationMs:1000, target:'game', intent:'Check return time'})]
    .map(e => ({...e, toolCallId:'shell-call', command}));
  const id = buildReport(events).bursts[0].alias;
  const expanded = buildReport(events, {only:[id], expand:[id]});
  const text = renderText(expanded);
  const html = renderHtml(expanded);
  assert.match(text, /Check travel time \(\+1 more\)/);
  assert.match(text, /Intent · Check return time/);
  assert.doesNotMatch(text, /THE-END|shell-call|2026-01-01T00:01:01/);
  assert.match(text, /--full-commands/);
  assert.ok(renderText(buildReport(events, {expand:[id], fullCommands:true})).includes(command));
  for (const elapsed of ['+0ms', '+19ms', '+1m 1.234s', '+1h 1s']) {
    assert.ok(text.includes(elapsed));
    assert.ok(html.includes(elapsed));
  }
  for (const band of ['under10','under100','under1000','over1000']) assert.ok(html.includes('class="latency ' + band + '"'));
  for (const target of ['game', 'editor', 'both']) assert.ok(html.includes('class="target ' + target + '">' + target));
  assert.match(html, /<details class="long-command"><summary[^>]*><code>[^<]+…<\/code><\/summary><code class="complete">[^<]+THE-END/);
  assert.doesNotMatch(html, /unsafe<tag>|<th>Event|<th>Shell|2026-01-01T00:01:01/);
  assert.equal(expanded.bursts[0].events[2].id, 'third');
});

test('transcript links keep compact purpose, saved evidence, and missing context readable', () => {
  const events = [call('a', 0), call('b', 120, {toolCallId:'shell-b'})];
  const report = buildReport(events, {limit:1});
  assert.equal(reportBursts(report).length, 1);
  assert.equal(reportBursts(report, true).length, 2);
  const current = report.bursts[0];
  const context = {status:'partial', summary:'Earlier agent update · Visiting the inventory screen', matched:1, calls:2,
    reason:'One unmatched call', evidence:[{kind:'response', text:'Inventory <worked>', line:391}]};
  Object.defineProperty(context, 'timeline', {value: [
    {...context.evidence[0], position:'after', toolCallId:'shell-b'}
  ]});
  current.context = context;
  const findings = [{id:'finding', claim:'The screen opened', burstIds:[], codexContext:[{burstId:current.id,context}]}];
  assert.match(renderText(report), /Visiting the inventory screen/);
  assert.doesNotMatch(renderText(report), /Inventory <worked>/);
  assert.doesNotMatch(JSON.stringify(report), /Inventory <worked>/);
  assert.match(renderHtml(report, findings), /line 391<\/b> Inventory &lt;worked&gt;/);
  const expanded = buildReport(events, {only:[current.alias], expand:[current.alias]});
  expanded.bursts[0].context = context;
  assert.match(renderText(expanded), /Agent update · Inventory <worked> \[line 391\]/);
  assert.match(JSON.stringify(expanded), /Inventory <worked>/);
  expanded.bursts[0].context = {status:'unavailable', summary:'No linked Codex context', reason:'Transcript unavailable', matched:0};
  assert.match(renderHtml(expanded), /No linked Codex context · Transcript unavailable/);
});

test('public updates bracket the entire shell, including a failure and retry, in all report formats', () => {
  const events = [
    call('start', 0, {toolCallId:'batch', command:'gdli launch'}),
    call('fail', 2, {toolCallId:'batch', command:'gdli inspect --wrong', outcome:'error', code:'bad_flag'}),
    call('retry', 5, {toolCallId:'next', command:'gdli inspect --game'})
  ];
  const name = buildReport(events).bursts[0].alias;
  const long = 'Checking the supported flags for this Godot version. '.repeat(4) + 'Retry with --game.';
  const note = (line, toolCallId, position, text, seconds, kind) => ({
    line, toolCallId, position, text, at:call('', seconds).at, kind
  });
  const context = {status:'matched', matched:2, calls:2, summary:'User request · Inspect the game',
    evidence:[{kind:'request', text:'Saved evidence only'}]};
  Object.defineProperty(context, 'timeline', {value:[
    note(10, 'batch', 'before', 'Opening the scene.', -1.1, 'commentary'),
    note(20, 'batch', 'after', 'The flag failed.', 3, 'response'),
    note(23, 'next', 'before', long, 4, 'reasoning_summary'),
    note(26, 'next', 'after', 'The retry <worked>.', 6, 'response')
  ]});
  function report(options) {
    const r = buildReport(events, {expand:[name], ...options});
    r.bursts[0].context = context;
    return r;
  }
  const expanded = report();
  const text = renderText(expanded), html = renderHtml(expanded);
  const ordered = ['Opening the scene.', 'gdli launch', 'gdli inspect --wrong', 'The flag failed.', 'Codex reasoning summary',
    'gdli inspect --game', 'The retry'];
  for (const output of [text, html.slice(html.indexOf('<tbody>'))]) {
    let previous = -1;
    for (const needle of ordered) {
      const where = output.indexOf(needle);
      assert.ok(where > previous, needle);
      previous = where;
    }
    assert.doesNotMatch(output, /Saved evidence only/);
  }
  assert.match(html, /<details class="long-note"><summary>/);
  assert.match(html, /The retry &lt;worked&gt;/);
  assert.equal((html.match(/<tr class="context-row">/g) || []).length, 4);
  assert.match(text, /−1.1s  Agent update/);
  const json = JSON.parse(JSON.stringify(expanded));
  assert.equal(json.summary.calls, 3);
  assert.deepEqual(json.bursts[0].context.evidence.map(n => [n.line, n.anchorEventId, n.position]),
    [[10,'start','before'], [20,'fail','after'], [23,'retry','before'], [26,'retry','after']]);

  for (const options of [{rows:1, offset:1}, {outcome:'error'}]) {
    const filtered = report(options);
    const detail = JSON.parse(JSON.stringify(filtered)).bursts[0];
    assert.deepEqual(detail.events.map(e => e.id), ['fail']);
    assert.deepEqual(detail.context.evidence.map(e => e.line), [20]);
    assert.match(renderText(filtered), /The flag failed/);
    assert.doesNotMatch(renderText(filtered), /Opening the scene|The retry|supported flags/);
    if (options.outcome) assert.doesNotMatch(renderHtml(filtered), /Opening the scene|The retry|supported flags/);
  }
  const compact = report({expand:[]});
  assert.doesNotMatch(JSON.stringify(compact), /Opening the scene|The flag failed|Saved evidence|supported flags/);
});
