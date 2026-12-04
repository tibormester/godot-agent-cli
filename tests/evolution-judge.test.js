const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const review = require('../addons/godot_agent_cli/cli/src/trace-review');
const lifecycle = require('../addons/gdli_evolution/lifecycle');
const {tick} = require('../addons/gdli_evolution/worker');

test('static gate, independent qualitative judgment, and interrupted retries share one frozen evidence window', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-judge-cycle-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:5}));
  const dir = path.join(root, '.gdli/evolution');
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
  const calls = path.join(dir, 'calls.jsonl');
  const runner = path.join(dir, 'runner.cjs');
  fs.writeFileSync(runner, [
    "const fs = require('node:fs');",
    "const job = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "if (job.stage !== 'judge') throw Error('Unexpected stage ' + job.stage);",
    "if (job.projectRoot || job.cwd || job.gdli) throw Error('Judge should receive only frozen data');",
    "if (fs.readdirSync('.').length) throw Error('Judge needs an empty working directory');",
    "const first = !fs.existsSync(process.argv[2]);",
    "fs.appendFileSync(process.argv[2], JSON.stringify(job) + '\\n');",
    "console.log(JSON.stringify({outcome:'pass', rationale:'Selection followed inspection.',",
    "  eventIds:first ? ['made-up-id'] : job.events.map(e => e.id)}));",
  ].join('\n'));
  fs.writeFileSync(path.join(dir,'config.json'), JSON.stringify({runner:{command:process.execPath,args:[runner,calls]}}));
  const base = 'a'.repeat(40), landed = 'b'.repeat(40);
  const make = (at, verb, projectRevision) => ({id:randomUUID(), at:new Date(at).toISOString(), verb,
    source:'development', target:'game', gdliSession:'demo', projectRevision, durationMs:1, outcome:'ok'});
  const packet = review.prepare(root, [make(Date.now()-10000,'inspect',base)]);
  const {id} = review.record(root,{packetId:packet.id,burstIds:[packet.bursts[0].id],claim:'Selection after inspection'});
  review.finish(root, packet.id);
  let state = lifecycle.open(root,id);
  const prediction = {verbs:['inspect','select'], minSamples:1,
    script:"const selected = events.find(e => e.verb === 'select'); return selected ? {outcome:'pass',rationale:'Selection observed',eventIds:[selected.id]} : {outcome:'insufficient',rationale:'Waiting for selection'};",
    rubric:'Did selection follow inspection in the same session?'};
  state = lifecycle.apply(root,id,state.revision,{kind:'propose',note:'Improve selection.',baseRevision:base,
    candidateRevision:landed,prediction,delivery:{schema:1,mode:'approval',policyHash:'c'.repeat(64),acceptanceHash:null,evaluationHash:null,
      baseRevision:base,candidateRevision:landed,reasons:['Explicit fixture review'],files:[]}});
  state = lifecycle.apply(root,id,state.revision,{kind:'verdict',verdict:'keep',note:'Checked selection.'});
  state = lifecycle.apply(root,id,state.revision,{kind:'approve',...state.attempts[0].delivery,note:'Reviewed fixture manually.'});
  state = lifecycle.land(root,id,state.revision,() => landed);
  const start = Date.parse(state.attempts[0].landedAt);
  function log(verb, offset) {
    const event = make(start + offset, verb, landed);
    const bucket = path.join(root,'.gdli/traces/events',event.at.slice(0,10),'development',event.at.slice(11,13));
    fs.mkdirSync(bucket,{recursive:true});
    fs.writeFileSync(path.join(bucket,event.id + '.json'),JSON.stringify(event));
    return event.id;
  }
  const inspect = log('inspect',1);
  await tick(root);
  assert.equal(fs.existsSync(calls),false);
  const select = log('select',2);
  await assert.rejects(tick(root), /event.*window/i);
  const pending = lifecycle.get(root,id);
  assert.equal(pending.status,'watching');
  assert.ok(pending.pendingJudgment);
  log('inspect',3); // Keep this call for the next window while the first judge backs off.
  const retry = await tick(root);
  assert.equal(retry.job,'waiting');
  assert.ok(Date.parse(retry.retryAt) > Date.now());
  const key = id + '-' + pending.pendingJudgment.requestRevision + '-judge';
  const jobDir = path.join(dir,'jobs',key);
  fs.unlinkSync(path.join(jobDir,'retry.json'));
  const success = await tick(root);
  assert.equal(success.job,'judge');
  assert.equal(success.state.status,'satisfied');
  assert.equal(success.state.attempts.length,1);
  const evaluated = fs.readFileSync(calls,'utf8').trim().split('\n').map(row => JSON.parse(row));
  assert.equal(evaluated.length,2);
  assert.deepEqual(evaluated[0],evaluated[1]);
  assert.deepEqual(evaluated[0].events.map(e => e.id),[inspect,select]);
  assert.equal(evaluated[0].rubric,prediction.rubric);
  assert.equal(evaluated[0].staticResult.outcome,'pass');
  assert.match(evaluated[0].instructions,/insufficient/);
  await tick(root);
  assert.equal(fs.readFileSync(calls,'utf8').trim().split('\n').length,2);
});
