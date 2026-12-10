const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {setTimeout:wait} = require('node:timers/promises');
const {startDashboard} = require('../addons/godot_agent_cli/cli/src/trace-dashboard');
const {runPage} = require('../addons/godot_agent_cli/cli/src/trace-dashboard-benchmarks');
const jobs = require('../addons/godot_agent_cli/cli/benchmark/jobs');

async function request(url, options) {
  for (let attempt = 0; ; attempt++) {
    try { return await fetch(url, options); }
    catch (error) {
      // A stalled loopback connection has sent no request body.
      if (attempt >= 2 || error.cause?.code !== 'ETIMEDOUT' || error.cause?.syscall !== 'connect') throw error;
    }
  }
}

test('Benchmarks saves cases, reviews pinned runs, and serves recorded evidence from the local dashboard', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-benchmarks-dashboard-'));
  const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8', windowsHide:true}).trim();
  let server;
  try {
    fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
    fs.writeFileSync(path.join(root, 'status.txt'), 'broken');
    fs.writeFileSync(path.join(root, 'grade.cjs'), `const text = require('node:fs').readFileSync('status.txt','utf8');
console.log(text);
process.exitCode = text === 'fixed' ? 0 : 1;
`);
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('add', '.');
    git('-c', 'user.name=GDLI', '-c', 'user.email=gdli@example.invalid', 'commit', '-qm', 'Broken fixture');
    const broken = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'status.txt'), 'fixed');
    git('add', 'status.txt');
    git('-c', 'user.name=GDLI', '-c', 'user.email=gdli@example.invalid', 'commit', '-qm', 'Known fix');
    const fixed = git('rev-parse', 'HEAD');
    server = await startDashboard(root, {port:0});
    const url = (route, params = {}) => new URL(route + (Object.keys(params).length ? '?' + new URLSearchParams(params) : ''), server.url);
    const index = await request(url('/benchmarks'));
    assert.equal(index.status, 200);
    const html = await index.text();
    const token = html.match(/data-token="([a-f0-9]{64})"/)[1];
    assert.match(html, /No benchmark runs yet/);
    assert.match(html, /href="\/benchmarks" aria-current="page">Benchmarks/);
    const post = (body, headers = {}) => request(url('/benchmarks/action'), {
      method:'POST', headers:{'Content-Type':'application/json', Origin:new URL(server.url).origin, 'X-GDLI-Console':token, ...headers},
      body:JSON.stringify(body),
    });
    const fixture = {id:'sample-case', title:'Fix <broken> state', projectRef:broken, fixedRef:fixed, prompt:'Restore the expected state.',
      prompts:{short:'Restore it.'}, grader:{kind:'node', path:'grade.cjs', ref:fixed, args:[]}};
    assert.equal((await post({action:'save-case', case:fixture}, {'X-GDLI-Console':'invalid'})).status, 403);
    assert.equal((await post({action:'save-case', case:fixture}, {Origin:'https://example.invalid'})).status, 403);
    assert.deepEqual(jobs.listCases(root), []);
    const save = await post({action:'save-case', case:fixture});
    assert.equal(save.status, 200, await save.clone().text());
    const cases = await (await request(url('/benchmarks/cases', {id:fixture.id}))).text();
    assert.match(cases, /Fix &lt;broken&gt; state/);
    assert.match(cases, /Edit Fix &lt;broken&gt; state/);
    assert.match(cases, /name="id" value="sample-case"[^>]+readonly/);
    const configure = await (await request(url('/benchmarks/new', {case:fixture.id}))).text();
    assert.match(configure, /Review run/);
    assert.match(configure, /Submit run/);
    const planRequest = {caseId:fixture.id, mode:'verify'};
    const preview = await post({action:'preview', request:planRequest});
    assert.equal(preview.status, 200, await preview.clone().text());
    const {fingerprint} = await preview.json();
    assert.ok(fingerprint);
    assert.deepEqual(jobs.listRuns(root), []);
    const stale = await post({action:'submit', request:{...planRequest, expectedFingerprint:'0'.repeat(64)}});
    assert.equal(stale.status, 409, await stale.clone().text());
    const submitted = await post({action:'submit', request:{...planRequest, expectedFingerprint:fingerprint}});
    assert.equal(submitted.status, 202, await submitted.clone().text());
    const {id} = await submitted.json();
    let run;
    for (let poll = 0; poll < 150; poll++) {
      run = jobs.getRun(root, id);
      if (run && !['queued', 'running'].includes(run.status)) break;
      await wait(75);
    }
    assert.equal(run?.status, 'completed', JSON.stringify(run));
    assert.equal(run.passed, true);
    assert.equal(run.attempts.length, 2);
    const detail = await (await request(url('/benchmarks/run', {id}))).text();
    assert.match(detail, /Pinned run inputs/);
    assert.match(detail, /<strong>Case verified<\/strong>/);
    assert.match(detail, /Passes \/ scored<\/th><td><strong>0 \/ 1[\s\S]*?<td><strong>1 \/ 1/);
    assert.match(detail, /Verification expects the baseline to fail and the candidate to pass/);
    assert.doesNotMatch(detail, /Median agent time/);
    assert.match(detail, /Fix &lt;broken&gt; state/);
    assert.ok(detail.includes(fixed) && detail.includes(broken));
    const artifact = Object.values(run.attempts[0].artifacts)[0];
    const artifactUrl = url('/benchmarks/artifact', {id, name:artifact});
    assert.equal((await request(artifactUrl)).status, 403);
    const evidence = await request(artifactUrl, {headers:{'X-GDLI-Console':token}});
    assert.equal(evidence.status, 200);
    assert.match(evidence.headers.get('content-type'), /^text\/plain/);
    assert.equal((await request(url('/benchmarks/artifact', {id, name:'../../project.godot'}), {headers:{'X-GDLI-Console':token}})).status, 404);
  } finally {
    await server?.close();
    fs.rmSync(root, {recursive:true, force:true, maxRetries:5, retryDelay:100});
  }
});

test('Benchmark comparisons show scores, medians, and unscored outcomes independently of completion', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-benchmark-comparison-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const id = 'run-01234567-89ab-4def-8123-456789abcdef';
  const dir = path.join(root, '.gdli', 'benchmarks', id);
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
    id, status:'completed', passed:false, plan:{case:{title:'Compare repaired inventory'}, mode:'agent'},
    attempts:[
      {side:'baseline', outcome:'fail', seconds:2, gradingSeconds:0.2},
      {side:'baseline', outcome:'pass', seconds:6, gradingSeconds:0.6},
      {side:'baseline', outcome:'timeout', seconds:100},
      {side:'baseline', outcome:'setup-error'},
      {side:'candidate', outcome:'pass', seconds:1, gradingSeconds:0.1},
      {side:'candidate', outcome:'pass', seconds:3, gradingSeconds:0.3, cleanupError:'File still open'},
      {side:'candidate', outcome:'cancelled'},
      {side:'candidate', outcome:'invalid-repair'},
    ],
  }));
  const {body} = runPage(root, {id});
  assert.match(body, /<strong>Completed<\/strong>/);
  assert.match(body, /Passes \/ scored<\/th><td><strong>1 \/ 2<\/strong>.*?\(50%\).*?<td><strong>2 \/ 2<\/strong>.*?\(100%\)/);
  assert.match(body, /Median agent time<\/th><td>4\.00 s<\/td><td>2\.00 s<\/td>/);
  assert.match(body, /Median grading time<\/th><td>0\.40 s<\/td><td>0\.20 s<\/td>/);
  assert.match(body, /Unscored attempts<\/th><td>1 timeout · 1 error<\/td><td>1 invalid repair · 1 cancelled<\/td>/);
  assert.match(body, /Cleanup issues<\/th><td>0<\/td><td>1<\/td>/);
});
