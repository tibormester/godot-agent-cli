const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {startDashboard} = require('../addons/godot_agent_cli/cli/src/trace-dashboard');

test('a project dashboard serves navigable pages and packaged assets without a Godot process', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-dashboard-http-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n[application]\nconfig/name="Panel & Tools"\n');
  const {url,server} = await startDashboard(root, {port:0});
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeIdleConnections?.(); }));
  assert.equal(server.address().address, '127.0.0.1');
  for (const page of ['', 'bursts?includeReview=1&outcome=error', 'reviews', 'reviews?tab=findings', 'docs', 'docs?group=observe']) {
    const res = await fetch(url + page);
    assert.equal(res.status, 200, page);
    const html = await res.text();
    assert.match(html, /Panel &amp; Tools/);
    assert.match(html, /<main id="main"/);
    assert.match(html, /href="\/reviews"/);
    assert.match(html, /href="\/docs"/);
    assert.doesNotMatch(html, /All sources|Activity by source|Apply filters|Retrieve logs|>Reset</);
    if (!page || page.startsWith('bursts?')) {
      assert.equal((html.match(/type="date"/g) || []).length, 2);
      assert.equal((html.match(/data-date-part="hour"/g) || []).length, 2);
      assert.equal((html.match(/data-date-part="minute"/g) || []).length, 2);
    }
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  for (const [name, content] of [['gdli.svg', 'image/svg+xml'], ['dashboard.css', 'text/css'], ['dashboard.js','text/javascript']]) {
    const res = await fetch(url + 'assets/' + name);
    assert.equal(res.headers.get('content-type').split(';')[0], content);
    assert.ok((await res.text()).length > 0);
  }
  for (const [page, code] of [['bursts?from=2026-02-31',400], ['bursts?rows=201',400], ['burst?id=unavailable',404], ['missing',404]]) {
    const res = await fetch(url + page);
    assert.equal(res.status, code, page);
    assert.match(await res.text(), /Return to overview/);
  }
  assert.equal((await fetch(url + 'console')).status, 403);
});

test('burst advanced filters round-trip through links and validate HTTP queries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-dashboard-filters-'));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5');
  const stamp = Date.now() - 60_000;
  for (const [i, target, verb] of [[0,'editor','node get'], [1,'game','node set'], [2,'auto','node get'], [3,'game','status'],
    [4,'both','kill'], [5,'game','cns factory inspect'], [6,'game','cns factory step'], [7,'game','cns combat cast']]) {
    const at = new Date(stamp + i * 1000).toISOString();
    const id = randomUUID();
    const bucket = path.join(root, '.gdli', 'traces', 'events', at.slice(0,10), 'development', at.slice(11,13));
    fs.mkdirSync(bucket, {recursive:true});
    fs.writeFileSync(path.join(bucket, id + '.json'), JSON.stringify({id, at, durationMs:10, gdliSession:'default',
      harness:'human', source:'development', target, verb, outcome:'ok', verbOrigin:verb.startsWith('cns ') ? 'project' : 'builtin', command:`gdli ${verb} --row-${i}`}));
  }
  const {url, close} = await startDashboard(root, {port:0});
  t.after(async () => { await close(); fs.rmSync(root, {recursive:true, force:true}); });
  const listing = await (await fetch(url + 'bursts')).text();
  const burst = new URL(listing.match(/href="(\/burst\?id=[^"]+)"/)[1].replaceAll('&amp;', '&'), url);
  assert.match(await (await fetch(burst)).text(), /<details class="advanced-filters">/);
  burst.searchParams.set('rows','1');
  for (const [key,value] of [['minDurationMs','10'],['maxDurationMs','10'],['target','editor'],['target','game'],['command','node']]) {
    burst.searchParams.append(key,value);
  }
  const response = await fetch(burst);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<details class="advanced-filters" open>/);
  assert.doesNotMatch(html, />Refresh<|[?&]refresh=1/);
  assert.match(html, /type="search" data-command-search aria-label="Search commands"/);
  const factory = html.match(/data-command-toggle="cns factory" aria-label="Subcommands of cns factory" aria-controls="([^"]+)" aria-expanded="true"/);
  assert.ok(factory);
  assert.ok(html.includes(`id="${factory[1]}"`));
  assert.doesNotMatch(html, /data-command-toggle="cns factory step"/);
  assert.match(html, /name="command" value="node" data-command-parent="" aria-label="node" checked/);
  assert.match(html, /name="command" value="node get" data-command-parent="node" aria-label="node get" checked/);
  assert.match(html, /data-command-group="cns">/);
  assert.match(html, /name="command" value="cns factory step" data-command-parent="cns factory"/);
  assert.match(html, /name="target" value="editor" checked/);
  assert.match(html, /name="target" value="game" checked/);
  assert.doesNotMatch(html, /name="target" value="(?:both|auto)"/);
  assert.match(html, /1–1 of 2 calls/);
  assert.match(html, /--row-0/);
  assert.doesNotMatch(html, /--row-[123]/);
  const next = new URL(html.match(/<a data-page class="button secondary" href="([^"]+)"/)[1].replaceAll('&amp;', '&'), url);
  assert.deepEqual(next.searchParams.getAll('target'), ['editor','game']);
  assert.equal(next.searchParams.get('command'), 'node');
  assert.equal(next.searchParams.get('maxDurationMs'), '10');
  assert.match(await (await fetch(next)).text(), /--row-1/);
  burst.searchParams.append('command','cns factory step');
  burst.searchParams.append('excludeCommand','node get');
  const combined = await (await fetch(burst)).text();
  assert.match(combined, /1–1 of 2 calls/);
  assert.match(combined, /--row-1/);
  assert.match(combined, /value="node get" data-command-parent="node" aria-label="node get">/);
  assert.match(combined, /value="cns factory step" data-command-parent="cns factory" aria-label="cns factory step" checked/);
  assert.match(combined, /value="cns factory" data-command-parent="cns" aria-label="cns factory">/);
  const combinedNext = new URL(combined.match(/<a data-page class="button secondary" href="([^"]+)"/)[1].replaceAll('&amp;', '&'), url);
  assert.deepEqual(combinedNext.searchParams.getAll('command'), ['node', 'cns factory step']);
  assert.equal(combinedNext.searchParams.get('excludeCommand'), 'node get');
  assert.match(await (await fetch(combinedNext)).text(), /--row-6/);
  const gameOrEditor = new URL(`/burst?id=${burst.searchParams.get('id')}&target=editor&command=kill`, url);
  assert.match(await (await fetch(gameOrEditor)).text(), /--row-4/);
  for (const params of ['minDurationMs=-1', 'minDurationMs=60&maxDurationMs=50', 'rows=10&rows=20']) {
    const invalid = await fetch(new URL(`/burst?id=${burst.searchParams.get('id')}&${params}`, url));
    assert.equal(invalid.status, 400, params);
    assert.match(await invalid.text(), /data-dashboard-error/);
  }
});

test('the local terminal uses one native shell and protects its input and output', {timeout:20000}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-shell-http-'));
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5');
  const {url, close} = await startDashboard(root, {port:0});
  t.after(async () => { await close(); fs.rmSync(root, {recursive:true, force:true}); });
  const html = await (await fetch(url)).text();
  const token = html.match(/data-token="([0-9a-f]{64})"/)[1];
  const session = html.match(/data-session="(dashboard-[0-9a-f-]+)"/)[1];
  const origin = new URL(url).origin;
  const command = (text, headers = {}) => fetch(url + 'console', {method:'POST',
    headers:{'Content-Type':'application/json', ...headers}, body:JSON.stringify({command:text})});
  const headers = {Origin:origin, 'X-GDLI-Console':token};
  assert.equal((await command('gdli status', {Origin:origin})).status, 403);
  assert.equal((await command('gdli status', {'X-GDLI-Console':token})).status, 403);
  assert.equal((await command('gdli status', {...headers, Origin:'https://example.invalid'})).status, 403);
  assert.equal((await command('gdli status', {...headers, 'Sec-Fetch-Site':'cross-site'})).status, 403);
  assert.equal((await command('a'.repeat(17000), headers)).status, 400);
  const stream = await fetch(url + 'console', {headers, signal:AbortSignal.timeout(10000)});
  assert.equal(stream.status, 200);
  const windows = process.platform === 'win32';
  for (const text of [
    windows ? '$value = "saved-shell-value"' : 'value=saved-shell-value',
    windows ? 'Write-Output $value | ForEach-Object { $_.ToUpperInvariant() }; Write-Output $env:GDLI_SESSION'
      : 'printf "%s\\n" "$value" | tr a-z A-Z; printf "%s\\n" "$GDLI_SESSION"',
    'gdli-unknown-terminal-command',
    'gdli --help',
  ]) assert.equal((await command(text, headers)).status, 202);
  let rest = '', out = '', errors = '';
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.kind === 'out') out += event.text;
      if (event.kind === 'error') errors += event.text;
    }
    if (/gdli launch/.test(out) && /gdli-unknown-terminal-command/.test(errors)) break;
  }
  assert.match(out, /SAVED-SHELL-VALUE/);
  assert.ok(out.includes(session));
  assert.match(out, /gdli launch/);
  assert.match(errors, /gdli-unknown-terminal-command.*(?:not found|not recognized)/s);
});

test('a matched Codex archive downloads by opaque link and rejects stale or forged access', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-dashboard-transcript-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const codexHome = path.join(root, 'codex');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5');
  const thread = randomUUID();
  const at = new Date(Date.now() - 60_000).toISOString();
  const archive = path.join(codexHome, 'archived_sessions', 'rollout-archive-' + thread + '.jsonl');
  fs.mkdirSync(path.dirname(archive), {recursive:true});
  const raw = [
    {type:'session_meta', payload:{id:thread}},
    {type:'response_item', payload:{type:'function_call', name:'exec_command', call_id:'test-call', arguments:'raw text here'}},
    {type:'response_item', payload:{type:'function_call_output', call_id:'test-call', output:'raw output here'}},
  ].map(row => JSON.stringify({...row, timestamp:at})).join('\n');
  fs.writeFileSync(archive, raw);
  const id = randomUUID();
  const bucket = path.join(root, '.gdli', 'traces', 'events', at.slice(0,10), 'development', at.slice(11,13));
  fs.mkdirSync(bucket, {recursive:true});
  fs.writeFileSync(path.join(bucket, id + '.json'), JSON.stringify({id, at, durationMs:10, threadId:thread, toolCallId:'test-call',
    harness:'codex', source:'development', target:'game', verb:'inspect', outcome:'ok'}));
  const {url, close} = await startDashboard(root, {port:0});
  t.after(close);
  const listing = await (await fetch(url + 'bursts')).text();
  const burst = listing.match(/href="(\/burst\?id=[^"]+)"/)[1].replaceAll('&amp;', '&');
  const detail = await (await fetch(new URL(burst + '&context=1', url))).text();
  assert.match(detail, /Download raw transcript/);
  assert.match(detail, /data-command-count><code><span class="command-token command-read"/);
  assert.match(detail, /<div class="burst-counts"><strong>1 call<\/strong><span class="badge result-ok">1 ok<\/span>/);
  assert.doesNotMatch(detail, /0 errors|0 unknown/);
  assert.doesNotMatch(detail, /raw (text|output) here/);
  const download = new URL(detail.match(/href="(\/transcript\?token=[^"]+)"/)[1], url);
  const res = await fetch(download);
  assert.match(res.headers.get('content-disposition'), /^attachment/);
  assert.equal(await res.text(), raw);
  assert.equal((await fetch(download, {headers:{'Sec-Fetch-Site':'cross-site'}})).status, 403);
  assert.equal((await fetch(url + 'transcript?token=' + randomUUID())).status, 404);
  fs.renameSync(archive, archive + '.old');
  fs.writeFileSync(archive, 'replacement');
  assert.equal((await fetch(download)).status, 404);
});

test('command colors distinguish operations and retain project prefix hues', () => {
  const {commandColors, projectPalette} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-colors');
  const names = ['cns combat inspect', 'cns combat cast', 'cns combat log', 'cns factory inspect'];
  const palette = projectPalette(names.map((name, i) => ({name, origin:'project', dashboard_hues:i === 0 ? [240, null, 210] : undefined})));
  assert.equal(palette.get('cns'), 240);
  assert.equal(palette.get(names[0]), 210);
  assert.notEqual(palette.get('cns combat'), palette.get('cns factory'));
  assert.equal(new Set(names.map(name => palette.get(name))).size, names.length);
  const colors = commandColors(palette);
  for (const [name, tone] of [['launch','utility'], ['status','utility'], ['inspect','read'],
    ['file read','read'], ['node set','write'], ['scene save','editor']]) {
    assert.match(colors.tag(name), new RegExp('command-' + tone));
  }
  const styled = colors.invocation('gdli --game cns combat inspect "cns combat inspect <value>"', {verb:names[0], verbOrigin:'project'});
  assert.match(styled, /^gdli --game <span[^>]+data-command-hue="240">cns<\/span>/);
  assert.match(styled, /<span[^>]+data-command-hue="210">inspect<\/span> &quot;cns combat inspect &lt;value&gt;&quot;$/);
});
