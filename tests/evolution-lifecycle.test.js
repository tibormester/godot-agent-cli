const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const review = require('../addons/godot_agent_cli/cli/src/trace-review');
const lifecycle = require('../addons/gdli_evolution/lifecycle');

const base = 'a'.repeat(40), candidate = 'b'.repeat(40);
function event(start, outcome, extra) {
  return {id:randomUUID(), at:new Date(start).toISOString(), durationMs:1, threadId:'one', harness:'codex',
    target:'game', source:'development', verb:'cns inspect', outcome, ...extra};
}
function setup(t, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-lifecycle-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const begin = Date.now() - 100000;
  const packet = review.prepare(root, [event(begin,'error'), event(begin+10,'ok'), event(begin+20,'ok',{target:'editor'})]);
  const {id} = review.record(root, {claim:'Clarify CNS inspect.',packetId:packet.id,burstIds:[packet.bursts[0].id]});
  review.finish(root, packet.id);
  const state = lifecycle.open(root, id, options);
  const apply = action => lifecycle.apply(root,id,lifecycle.get(root,id).revision,action);
  const propose = (prediction = {}, overrides = {}) => apply({kind:'propose', note:'Clarify help.', baseRevision:base,
    candidateRevision:candidate, prediction:{verb:'cns inspect', target:'game', metric:'errorRate', minSamples:2, maxRate:0,...prediction},...overrides});
  const approve = () => apply({kind:'verdict',verdict:'keep',note:'Ran the comparison.'});
  const land = () => lifecycle.land(root,id,lifecycle.get(root,id).revision,s => s.attempts.at(-1).candidateRevision);
  return {root,id,state,apply,propose,approve,land};
}

test('baseline, immutable verifications, repeated calls, reopened cycles, escalation and explicit restart', t => {
  const {root,id,propose,approve,land,apply} = setup(t,{maxAttempts:1});
  const saved = propose().attempts[0];
  assert.deepEqual([saved.baseline.samples,saved.baseline.adverse,saved.baseline.unversioned],[2,1,2]);
  assert.equal(saved.prediction.evaluator, 'gdli-outcomes-v1');
  approve();
  const first = land(), start = Date.parse(first.attempts[0].landedAt) + 20;
  const use = (i, outcome, extra) => event(start + i, outcome, {projectRevision:candidate,...extra});
  const observe = (rows, options) => lifecycle.observe(root,id,rows,options);
  const good = use(1,'ok'), unrelated = use(2,'ok',{projectRevision:base}), descendant = 'c'.repeat(40);
  const rows = [good, use(-100,'error'), use(2,'unknown'), use(3,'error',{reviewActivity:true}), use(4,'error',{source:'experiment'}),
    use(5,'error',{projectRevision:undefined}), use(6,'error',{target:'editor'}), unrelated];
  assert.equal(observe(rows).progress.samples, 1);
  const same = observe(rows);
  assert.equal(same.revision, first.revision + 1);
  const success = observe([use(7,'ok',{projectRevision:descendant})],{isDescendant:(a,b) => a === candidate && b === descendant});
  assert.deepEqual([success.status,success.progress.samples,success.attempts[0].verifications[0].samples],['satisfied',0,2]);
  const bad = observe([use(8,'error'),use(9,'ok')]);
  assert.deepEqual([bad.status,bad.cycle,bad.attempts[0].status],['open',2,'regressed']);
  assert.equal(bad.attempts[0].verifications[1].rate,0.5);
  const followUp = propose({}, {baseRevision:candidate,candidateRevision:descendant}).attempts[1];
  assert.deepEqual([followUp.baseline.source,followUp.baseline.window,followUp.baseline.samples,followUp.baseline.rate],
    ['verification',2,2,0.5]);
  approve(); const second = land();
  const later = Date.parse(second.attempts[1].landedAt) + 100;
  assert.equal(observe([event(later,'error',{projectRevision:descendant}), event(later+10,'error',{projectRevision:descendant})]).status, 'escalated');
  assert.throws(() => propose(), /escalated/);
  assert.equal(apply({kind:'reopen',note:'A maintainer identified a new target.'}).cycle, 3);
  const rowsOnDisk = lifecycle.history(root,id).filter(rev => rev.kind === 'evidence');
  assert.equal(rowsOnDisk.flatMap(r => r.samples).filter(s => s.id === good.id).length,1);
  assert.deepEqual(lifecycle.get(root,id).attempts[0].prediction,saved.prediction);
});

test('retry windows retain cross-wake provenance, exclude unknown callers and separate independent targets', t => {
  const {root,id,propose,approve,land} = setup(t);
  const proposal = propose({metric:'retryRate', minSamples:4,maxRate:0.25});
  assert.equal(proposal.attempts[0].baseline.adverse,1);
  approve(); const state = land(), start = Date.parse(state.attempts[0].landedAt) + 10;
  const use = (i, outcome, extra) => event(start + i, outcome, {projectRevision:candidate,...extra});
  lifecycle.observe(root,id,[use(0,'error'),use(3,'error',{threadId:undefined,gdliSession:undefined})]);
  const later = lifecycle.observe(root,id,[use(5,'ok'),use(10,'ok'),use(11,'ok',{threadId:'two'})]);
  assert.equal(later.status,'satisfied');
  assert.equal(later.attempts[0].verifications[0].adverse,1);
  assert.equal(lifecycle.history(root,id).filter(e=>e.kind==='evidence').flatMap(e=>e.samples).length,4);
});

test('core and plugin corrections fence old verdicts and unlanded approved work', t => {
  const {root,id,propose,approve,apply} = setup(t);
  const stale = propose();
  review.record(root,{findingId:id,kind:'correction',note:'The editor target was misclassified.'});
  assert.throws(() => lifecycle.apply(root,id,stale.revision,{kind:'verdict',verdict:'keep',note:'Old comparison'}),/Stale/);
  const revised = lifecycle.get(root,id);
  assert.equal(revised.status,'open');
  assert.equal(revised.traceRevision,1);
  propose(); const approved = approve();
  apply({kind:'correction',note:'The reviewed fixture also changed.'});
  let invoked = false;
  assert.throws(() => lifecycle.land(root,id,approved.revision,() => { invoked = true; return candidate; }),/Stale/);
  assert.equal(invoked,false);
});

test('proposal, checker and disposition preserve validated references to experiment evidence', t => {
  const {root,id,state,propose,apply} = setup(t);
  const experiment = () => {
    const packet = review.prepare(root,[event(Date.now(),'ok',{source:'experiment'})],{source:'experiment'});
    review.finish(root,packet.id);
    return {packetId:packet.id, burstIds:[packet.bursts[0].id]};
  };
  const proposal = experiment(), check = experiment();
  assert.throws(() => propose({}, {experiment:{packetId:state.packetId,burstIds:state.burstIds}}), /experiment packet/);
  assert.throws(() => propose({}, {experiment:{packetId:proposal.packetId,burstIds:check.burstIds}}), /burst/);
  assert.deepEqual(propose({}, {experiment:proposal}).attempts[0].proposalExperiment,proposal);
  const revised = apply({kind:'verdict',verdict:'simplify',note:'Needs a smaller change.',experiment:check});
  assert.deepEqual(revised.attempts[0].reviewExperiment,check);
  const deferred = apply({kind:'decision',disposition:'defer',note:'Wait for an editor fixture.',experiment:check});
  assert.deepEqual(deferred.decision.experiment,check);
  assert.deepEqual(lifecycle.history(root,id).filter(r=>r.experiment).map(r=>r.experiment),[proposal,check,check]);
});

test('script gate and rubric freeze an expanding cross-verb evidence window, persist citations and wait on insufficient evidence', t => {
  const {root,id,propose,approve,land,apply} = setup(t);
  const prediction = {verbs:['cns inspect','cns compare'], minSamples:2, maxEvents:4,
    rubric:'Did the follow-up check use the inspected target?', script:[
      'const linked = events.find(e => e.verb === "cns compare" && events.some(prev => prev.verb === "cns inspect" && prev.threadId === e.threadId));',
      'if (!linked) return {outcome:"insufficient",rationale:"Wait for a comparison."};',
      'return {outcome:"pass",rationale:"Both operations were observed in one thread.",eventIds:[linked.id]};'
    ].join('\n')};
  assert.throws(() => propose({}, {prediction:{...prediction, script:'return ('}}));
  const saved = propose({}, {prediction}).attempts[0];
  assert.equal(saved.baseline.samples,3);
  approve();
  const landed = land(), start = Date.parse(landed.attempts[0].landedAt) + 5;
  const use = (i,verb,more) => event(start+i,'ok',{verb, projectRevision:candidate,
    code:'check', stage:'dispatch', evalMode:'inline', intent:'private goal', command:'private args', ...more});
  const calls = [use(1,'cns inspect'),use(2,'cns inspect'),use(3,'cns compare'),use(4,'cns compare')];
  const observe = rows => lifecycle.observe(root,id,rows);
  const waiting = observe([...calls.slice(0,2),use(4,'cns compare',{reviewActivity:true}),use(5,'other')]);
  assert.equal(waiting.status,'watching');
  assert.equal(waiting.attempts[0].verifications[0].outcome,'insufficient');
  assert.equal(waiting.progress.needed,2);
  assert.equal(observe(calls.slice(0,2)).revision,waiting.revision);
  assert.equal(observe(calls.slice(0,3)).progress.needed,1);
  const pending = observe(calls);
  const request = pending.pendingJudgment;
  assert.equal(request.events.length,4);
  assert.equal(request.staticResult.outcome,'pass');
  assert.equal(request.events[0].code,'check');
  assert.equal(request.events[0].command,undefined);
  assert.equal(request.events[0].intent,undefined);
  assert.equal(observe(calls).revision,pending.revision);
  assert.throws(() => apply({kind:'judge',outcome:'pass',rationale:'yes',eventIds:[]}),/eventIds/);
  assert.throws(() => apply({kind:'judge',outcome:'pass',rationale:'yes',eventIds:['no-such-event']}),/outside/);
  const checked = apply({kind:'judge',outcome:'insufficient',rationale:'Need a completed inspection after the comparison.',
    eventIds:[calls[2].id],reviewer:'project-runner'});
  assert.equal(checked.status,'watching');
  assert.equal(checked.attempts[0].verifications.at(-1).reviewer,'project-runner');
  assert.equal(observe(calls).revision,checked.revision);
  const next = observe([use(5,'cns inspect'),use(6,'cns compare')]);
  assert.equal(next.pendingJudgment.events.length,4);
  assert.equal(next.pendingJudgment.events[0].id,calls[2].id);
  const last = next.pendingJudgment.events.at(-1).id;
  const success = apply({kind:'judge',outcome:'pass',rationale:'A follow-up inspection is now present.',eventIds:[last],reviewer:'project-runner'});
  assert.equal(success.status,'satisfied');
  assert.equal(success.pendingJudgment,undefined);
  const captured = lifecycle.history(root,id).filter(e=>e.kind==='captured').flatMap(e=>e.samples);
  assert.equal(captured.length,6);
  assert.equal(captured[0].command,undefined);
});

test('agent-only rules and terminal script errors retain the measured attempt and its history', t => {
  const {root,id,propose,approve,land,apply} = setup(t,{maxAttempts:2});
  propose({}, {prediction:{rubric:'Did the user exercise the workaround?', includeCommands:true}});
  approve();
  const start = Date.parse(land().attempts[0].landedAt) + 5;
  const action = event(start,'ok',{projectRevision:candidate, command:'gdli inspect', intent:'check the inventory'});
  const pending = lifecycle.observe(root,id,[action]);
  assert.equal(pending.pendingJudgment.events[0].intent,action.intent);
  assert.equal(pending.pendingJudgment.events[0].command,action.command);
  const failed = apply({kind:'judge',outcome:'fail',rationale:'The workaround is still required.',eventIds:[action.id]});
  assert.equal(failed.status,'open');
  const script = 'while(true) {}';
  const next = propose({}, {prediction:{script},baseRevision:candidate,candidateRevision:'d'.repeat(40)});
  assert.equal(next.attempts[1].baseline.source,'verification');
  approve();
  const later = Date.parse(land().attempts[1].landedAt) + 5;
  const result = lifecycle.observe(root,id,[event(later,'ok',{projectRevision:'d'.repeat(40)})]);
  assert.equal(result.status,'escalated');
  assert.equal(result.attempts[1].status,'checker-error');
  assert.equal(result.attempts[1].verifications[0].outcome,'checker-error');
  assert.match(result.attempts[1].verifications[0].rationale,/interrupted|timed out|TIMEOUT/i);
});

test('script-only predictions run with isolated built-ins and disjoint windows reconsider a satisfied change', t => {
  const {root,id,propose,approve,land} = setup(t);
  const script = [
    'if ([typeof process, typeof require, typeof fetch, typeof Math.random].some(x => x !== "undefined")) throw Error("unexpected host API");',
    'return {outcome:events[0].durationMs < 100 ? "pass" : "fail", rationale:"Measured duration against 100ms.",eventIds:[events[0].id]};'
  ].join('\n');
  propose({}, {prediction:{script,maxEvents:1}});
  approve();
  const start = Date.parse(land().attempts[0].landedAt) + 5;
  const calls = [event(start,'ok',{projectRevision:candidate}),event(start+10,'ok',{durationMs:150,projectRevision:candidate})];
  const first = lifecycle.observe(root,id,calls);
  assert.equal(first.status,'satisfied');
  assert.equal(first.progress.needed,0);
  const second = lifecycle.observe(root,id,[]);
  assert.equal(second.status,'open');
  assert.equal(second.attempts[0].status,'regressed');
  assert.deepEqual(second.attempts[0].verifications.map(v=>v.eventIds),calls.map(e=>[e.id]));
});

test('an idle rubric wake consumes all 80 eligible calls in one judgment then waits for fresh activity', t => {
  const {root,id,propose,approve,land,apply} = setup(t);
  propose({}, {prediction:{rubric:'Check how the full sequence completed.',minSamples:1,maxEvents:128}});
  approve();
  const start = Date.parse(land().attempts[0].landedAt) + 5;
  const uses = Array.from({length:80}, (_,i) => event(start+i,'ok',{projectRevision:candidate}));
  const pending = lifecycle.observe(root,id,uses);
  assert.deepEqual(pending.pendingJudgment.events.map(e=>e.id),uses.map(e=>e.id));
  const complete = apply({kind:'judge',outcome:'pass',rationale:'The sequence finished.',eventIds:[uses[79].id]});
  assert.equal(complete.progress.needed,1);
  const unchanged = lifecycle.observe(root,id,uses);
  assert.equal(unchanged.revision,complete.revision);
  assert.equal(unchanged.pendingJudgment,undefined);
  assert.equal(unchanged.attempts[0].verifications.length,1);
});

test('script rules can parse timestamps and consistently replay the clock at the latest event', t => {
  const {root,id,propose,approve,land} = setup(t);
  const script = [
    'const elapsed = Date.parse(events[1].at) - Date.parse(events[0].at);',
    'const last = new Date(events[1].at);',
    'const pinned = +last === Date.now() && +last === +new Date() && Date() === last.toString();',
    'const utc = Date.UTC(2000, 0, 1) === +new Date(2000, 0, 1) && last.getTimezoneOffset() === 0;',
    'return {outcome:elapsed === 18750 && pinned && utc ? "pass" : "fail", rationale:String(elapsed),eventIds:events.map(e=>e.id)};'
  ].join('\n');
  propose({}, {prediction:{script,minSamples:2}});
  approve();
  const start = Date.parse(land().attempts[0].landedAt) + 5;
  const events = [event(start,'ok',{projectRevision:candidate}),event(start+18750,'ok',{projectRevision:candidate})];
  const result = lifecycle.observe(root,id,events);
  assert.equal(result.attempts[0].verifications[0].outcome,'pass');
  assert.equal(result.attempts[0].verifications[0].rationale,'18750');
});

test('journal recovers an interrupted local landing before importing a subsequently written correction', t => {
  const {root,id,propose,approve} = setup(t);
  const git = (...args) => execFileSync('git', args, {cwd:root,encoding:'utf8',windowsHide:true}).trim();
  git('init','--quiet');
  git('config','user.name','GDLI');
  git('config','user.email','test@example.invalid');
  git('commit','--allow-empty','--quiet','-m','base');
  const baseRevision = git('rev-parse','HEAD'), branch = git('symbolic-ref','HEAD');
  git('checkout','--detach','--quiet');
  git('commit','--allow-empty','--quiet','-m','candidate');
  const candidateRevision = git('rev-parse','HEAD');
  git('checkout','--quiet',branch.slice('refs/heads/'.length));
  propose({}, {baseRevision,candidateRevision,branch});
  const checked = approve();
  assert.throws(() => lifecycle.land(root,id,checked.revision,() => {
    assert.throws(() => review.record(root,{findingId:id,kind:'correction',note:'Late correction'}),/busy/);
    git('merge','--ff-only',candidateRevision);
    throw new Error('simulated process loss');
  }),/simulated process loss/);
  review.record(root,{findingId:id,kind:'correction',note:'Follow up after deployment'});
  const next = lifecycle.get(root,id);
  assert.equal(next.status,'open');
  assert.equal(next.attempts[0].projectRevision,candidateRevision);
  assert.deepEqual(lifecycle.history(root,id).slice(-3).map(r=>r.kind),['landingIntent','land','correction']);
});
