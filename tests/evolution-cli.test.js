const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {spawnSync} = require('node:child_process');

// Each tick starts a fresh Node process and uses only a local executable as the evaluator.
test('the installed improvement plugin lands candidates, measures ordinary use, and escalates one finding', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-cycle-'));
  t.after(() => fs.rmSync(fixture, {recursive:true, force:true, maxRetries:5, retryDelay:100}));
  const project = path.join(fixture, 'game');
  fs.mkdirSync(project);
  const from = path.resolve(__dirname, '../addons');
  for (const addon of ['godot_agent_cli', 'gdli_evolution']) {
    const source = path.join(from, addon);
    fs.cpSync(source, path.join(project, 'addons', addon), {recursive:true, filter:file => file !== path.join(source, 'dist')});
  }
  const subject = 'addons/combat/inspect-help.txt';
  fs.mkdirSync(path.dirname(path.join(project, subject)));
  fs.writeFileSync(path.join(project, subject), 'Inspect a target.\n');
  fs.writeFileSync(path.join(project, 'project.godot'), 'config_version=5\n');
  fs.writeFileSync(path.join(project, '.gitignore'), '.gdli/\n.godot/\n');
  function run(command, args) {
    const result = spawnSync(command, args, {cwd:project, encoding:'utf8', windowsHide:true, timeout:30000});
    assert.equal(result.status, 0, [command, ...args, result.error?.message, result.stderr, result.stdout].join('\n'));
    return result.stdout.trim();
  }
  const git = (...args) => run('git', args);
  git('init', '-q');
  git('config', 'user.name', 'GDLI fixture');
  git('config', 'user.email', 'gdli@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('commit', '-qm', 'Install both project add-ons');
  const baseline = git('rev-parse', 'HEAD');
  const runner = path.join(fixture, 'reviewer.cjs');
  fs.writeFileSync(runner, `
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    const job = JSON.parse(fs.readFileSync(0, 'utf8'));
    const subject = ${JSON.stringify(subject)};
    let result;
    switch (job.stage) {
      case 'acceptance':
        result = {acceptance:{kind:'custom',objective:'Clarify the game inspect target.',checks:[{id:'inspect-help',template:'custom',
          command:{tool:'gdli',args:['inspect'],timeoutMs:1000},assertion:{rubric:'The inspect help clearly names the game target.'},baselineExpected:'fail',candidateExpected:'pass'}]}};
        break;
      case 'investigate':
        result = {findings:[{claim:'Improve inspect for the game target.',burstIds:[job.packet.bursts[0].id]}]};
        break;
      case 'propose':
        assert.notEqual(path.resolve(process.cwd()), path.resolve(job.projectRoot));
        fs.appendFileSync(subject, 'Use the game target.\\n');
        result = {disposition:'accept', prediction:{verb:'inspect',target:'game',metric:'errorRate',maxRate:0,minSamples:2},note:'Clarify the target.'};
        break;
      case 'check':
        assert.match(fs.readFileSync(subject, 'utf8'), /Use the game target/);
        result = {verdict:'keep',note:'Checked the help output in the candidate.'};
        break;
      default: throw Error('Unexpected stage: ' + job.stage);
    }
    console.log(JSON.stringify(result));
  `);
  const config = path.join(project, '.gdli/evolution/config.json');
  fs.mkdirSync(path.dirname(config), {recursive:true});
  fs.writeFileSync(config, JSON.stringify({runner:{command:process.execPath,args:[runner]},maxAttempts:2,minBursts:3,minThreads:3,
    monitoring:{confirmFailures:2,confirmationCooldownMs:0}}));
  const cli = (...args) => JSON.parse(run(process.execPath, ['addons/gdli_evolution/cli.js', ...args]));
  const tick = () => cli('tick');
  function use(projectRevision, outcome, overrides = {}) {
    const id = randomUUID();
    const at = new Date().toISOString();
    const event = {id, at, projectRevision, durationMs:1, source:'development', threadId:'ordinary-use',
      verb:'inspect', target:'game', stage:'dispatch', code:outcome === 'error' ? 'bad_params' : null, outcome, ...overrides};
    const dir = path.join(project, '.gdli/traces/events', at.slice(0, 10), event.source, at.slice(11, 13));
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(event));
  }
  for (const threadId of ['chat-one','chat-two','chat-three']) use(baseline, 'error', {threadId});
  assert.equal(tick().job, 'investigate');
  const proposal = until('propose');
  assert.equal(proposal.job, 'propose');
  const id = proposal.findingId;
  assert.equal(git('rev-parse', 'HEAD'), baseline);
  assert.equal(fs.readFileSync(path.join(project, subject), 'utf8'), 'Inspect a target.\n');
  function checkAndLand(simulateInterruption = false) {
    const checked = tick();
    assert.equal(checked.job, 'check');
    assert.equal(checked.state.status,'awaiting-approval');
    const attempt=checked.state.attempts.at(-1);
    if (simulateInterruption) {
      const active = path.join(project, subject);
      fs.appendFileSync(active, 'Uncommitted game edit.\n');
      const approval=cli('approve',id,'--revision',String(checked.state.revision),'--candidate',attempt.candidateRevision,'--note','Reviewed exact project command help change.');
      assert.equal(approval.job,'waiting');
      assert.equal(git('rev-parse', 'HEAD'), baseline);
      assert.match(fs.readFileSync(active, 'utf8'), /Uncommitted game edit/);
      git('restore', '--', subject);
      // A separately completed exact approved delivery is safely recognized.
      git('merge', '--ff-only', '--no-edit', checked.state.attempts.at(-1).candidateRevision);
      assert.equal(tick().job,'land');
    } else {
      assert.equal(cli('approve',id,'--revision',String(checked.state.revision),'--candidate',attempt.candidateRevision,'--note','Reviewed exact project command help change.').job,'land');
    }
    assert.equal(git('status', '--porcelain'), '');
    return git('rev-parse', 'HEAD');
  }
  const candidate = checkAndLand(true);
  assert.notEqual(candidate, baseline);
  use(baseline, 'error');
  use(candidate, 'error', {reviewActivity:true});
  use(candidate, 'error', {target:'editor'});
  use(candidate, 'ok');
  tick();
  let state = cli('status', id);
  assert.equal(state.status, 'watching');
  assert.equal(state.progress.samples, 1);
  tick();
  assert.equal(cli('status', id).progress.samples, 1);
  use(candidate, 'ok');
  tick();
  assert.equal(cli('status', id).status, 'target-met');
  use(candidate, 'error');
  use(candidate, 'error');
  tick();
  assert.equal(cli('status',id).status,'suspected-regression');
  use(candidate,'error');
  use(candidate,'error');
  // Two independent failed windows reopen the same bounded finding.
  function until(stage) {
    for (let n = 0; n < 3; n++) {
      const result = tick();
      if (result.job === stage) return result;
    }
    assert.fail('Expected ' + stage);
  }
  for (let attempt = 0; attempt < 1; attempt++) {
    assert.equal(until('propose').findingId, id);
    const next = checkAndLand();
    use(next, 'error');
    use(next, 'error');
    tick();
    assert.equal(cli('status',id).status,'suspected-regression');
    use(next,'error');
    use(next,'error');
  }
  tick();
  state = cli('status', id);
  assert.equal(state.status, 'escalated');
  assert.equal(state.attempts.length, 2);
  assert.equal(state.attempts[0].verifications[0].passed, true);
  assert.equal(state.attempts[0].verifications[1].passed, false);
  assert.equal(state.attempts[1].verifications[0].passed, false);
  assert.equal(git('rev-list', '--count', baseline + '..HEAD'), '2');
  for (const threadId of ['new-one', 'new-two', 'new-three']) use(git('rev-parse','HEAD'), 'error', {threadId});
  const followup = tick();
  assert.equal(followup.job, 'investigate');
  assert.deepEqual(followup.findings, [id]);
  assert.equal(cli('status').findings.length, 1);
  assert.ok(require('../addons/godot_agent_cli/cli/src/trace-review').finding(project,id).revisions
    .some(r => r.packetId === followup.packetId));
});

test('a failing project evaluator backs off its job while another finding advances', async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-evolution-retry-'));
  t.after(() => fs.rmSync(project, {recursive:true,force:true,maxRetries:5}));
  const {tick} = require('../addons/gdli_evolution/worker');
  const review = require('../addons/godot_agent_cli/cli/src/trace-review');
  const lifecycle = require('../addons/gdli_evolution/lifecycle');
  const git = (...args) => {
    const result = spawnSync('git', args, {cwd:project,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);
  };
  fs.writeFileSync(path.join(project,'project.godot'),'config_version=5\n');
  git('init','-q');
  git('add','project.godot');
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','baseline');
  const event = {id:randomUUID(),at:new Date().toISOString(),source:'development',verb:'inspect',target:'game',outcome:'error',durationMs:1};
  const packet = review.prepare(project,[event]);
  const ids = ['First issue','Second issue'].map(claim => {
    const result = review.record(project,{packetId:packet.id,burstIds:[packet.bursts[0].id],claim});
    lifecycle.open(project,result.id);
    return result.id;
  }).sort();
  review.finish(project,packet.id);
  const configDir = path.join(project,'.gdli','evolution');
  const runner = path.join(configDir,'runner.cjs');
  fs.writeFileSync(runner,`const fs = require('node:fs');
    const job = JSON.parse(fs.readFileSync(0,'utf8'));
    if (job.findingId === ${JSON.stringify(ids[0])}) process.exit(1);
    console.log(JSON.stringify({disposition:'defer',note:'Need editor evidence.'}));`);
  fs.writeFileSync(path.join(configDir,'config.json'), JSON.stringify({runner:{command:process.execPath,args:[runner]}}));
  await assert.rejects(tick(project),/evaluator failed/);
  const other = await tick(project);
  assert.deepEqual([other.findingId,other.state.status],[ids[1],'deferred']);
  const delayed = await tick(project);
  assert.equal(delayed.job,'waiting');
  assert.ok(Date.parse(delayed.retryAt) > Date.now());
  assert.equal(lifecycle.get(project,ids[0]).attempts.length,0);
});
