const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');
const {subscribe, cadenceStatus, HOUR} = require('../addons/gdli_evolution/scheduler');
const {writeJSON} = require('../addons/gdli_evolution/evaluator');
const {start, finish} = require('../addons/godot_agent_cli/cli/src/trace-store');
const {isRunning} = require('../addons/godot_agent_cli/cli/src/processes');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gdli-cadence-'));
  const dir = path.join(root, '.gdli/evolution');
  fs.mkdirSync(dir, {recursive:true});
  const module = path.join(root,'addons/gdli_evolution/gdli_module.gd');
  fs.mkdirSync(path.dirname(module), {recursive:true});
  fs.writeFileSync(module, 'extends RefCounted');
  fs.writeFileSync(path.join(root,'project.godot'),'[editor_plugins]\nenabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")\n');
  const subscriptions = [];
  t.after(() => {
    for (const s of subscriptions) s.close();
    fs.rmSync(root, {recursive:true, force:true, maxRetries:6});
  });
  return {root, dir,
    activity(at = Date.now()) { writeJSON(path.join(dir, 'activity.json'), {id:randomUUID(), at, phase:'finish'}); },
    watch(options) { const s = subscribe(root, options); subscriptions.push(s); return s; },
    cursor() { return JSON.parse(fs.readFileSync(path.join(dir, 'cadence.json'), 'utf8')); }};
}

async function until(fn) {
  const deadline = Date.now() + 5000;
  while (!fn() && Date.now() < deadline) await delay(10);
  assert.ok(fn(), 'Timed out waiting for the scheduler');
}

test('ordinary trace starts and completions wake enabled projects, while review traffic stays silent', t => {
  const {root,dir} = fixture(t);
  const project = path.join(root, 'project.godot'), mark = path.join(dir, 'activity.json');
  const module = path.join(root,'addons/gdli_evolution/gdli_module.gd');
  fs.mkdirSync(path.dirname(module),{recursive:true}); fs.writeFileSync(module,'extends RefCounted');
  fs.writeFileSync(project,'config_version=5\n');
  const keys = ['GDLI_TRACE','GDLI_TRACE_SOURCE','GDLI_TRACE_REVIEW','GDLI_HARNESS'];
  const original = Object.fromEntries(keys.map(k => [k,process.env[k]]));
  Object.assign(process.env,{GDLI_TRACE:'1',GDLI_TRACE_SOURCE:'development',GDLI_TRACE_REVIEW:'0',GDLI_HARNESS:'human'});
  t.after(() => { for (const key of keys) {
    if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  } });
  finish(start(root,'inspect'),0);
  assert.equal(fs.existsSync(mark),false);
  fs.appendFileSync(project,'[editor_plugins]\nenabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")\n');
  for (const [source,review] of [['test','0'],['experiment','0'],['review','0'],['development','1']]) {
    Object.assign(process.env,{GDLI_TRACE_SOURCE:source,GDLI_TRACE_REVIEW:review});
    finish(start(root,'inspect'),0);
    assert.equal(fs.existsSync(mark),false);
  }
  Object.assign(process.env,{GDLI_TRACE_SOURCE:'development',GDLI_TRACE_REVIEW:'0'});
  const call = start(root,'inspect');
  assert.equal(JSON.parse(fs.readFileSync(mark)).phase,'start');
  finish(call,1);
  const end = JSON.parse(fs.readFileSync(mark));
  assert.equal(end.id,call.event.id); assert.equal(end.phase,'finish');
});

test('the quiet deadline resets on activity, drains all ready stages, and stays asleep after restart', async t => {
  assert.equal(HOUR, 3600000);
  const p = fixture(t), idleMs = 260;
  const stages = ['investigate','propose','check','land','observe','judge','idle'];
  let ticks = 0;
  const tick = async () => ({job:stages[ticks++]});
  const sub = p.watch({idleMs,tick});
  p.activity();
  await delay(130);
  p.activity();
  await delay(160);
  assert.equal(ticks,0);
  await until(() => ticks === stages.length);
  await until(() => Boolean(p.cursor().completed));
  sub.close();
  p.watch({idleMs,tick});
  await delay(idleMs + 40);
  assert.equal(ticks,stages.length);
});

test('an early timer wake rearms the quiet deadline without another filesystem event', async t => {
  const p = fixture(t), idleMs = 250;
  const nativeTimeout = global.setTimeout;
  let earlyWake = false, ticks = 0;
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
    if (callback.name === 'work' && !earlyWake) {
      earlyWake = true;
      return nativeTimeout(callback, 0, ...args);
    }
    return nativeTimeout(callback, ms, ...args);
  });
  // Startup recovers no raw events, so no later cursor write can rescue the
  // discarded wake. Only rearming the timer can advance this activity.
  p.activity();
  p.watch({idleMs, tick:async () => { ticks++; return {job:'idle'}; }});
  await delay(40);
  assert.equal(earlyWake, true);
  assert.equal(ticks, 0);
  await until(() => ticks === 1 && p.cursor().completed);
  await delay(40);
  assert.equal(ticks, 1);
});

test('new development during evaluation postpones its next stage, then follows a persisted retryAt', async t => {
  const p = fixture(t), idleMs = 170;
  let release, ticks = 0;
  const tick = async () => {
    ticks++;
    if (ticks === 1) { await new Promise(resolve => {release = resolve;}); return {job:'propose'}; }
    if (ticks === 2) return {job:'waiting',retryAt:new Date(Date.now()+1200).toISOString()};
    return {job:'idle'};
  };
  p.activity(Date.now()-HOUR);
  const first = p.watch({idleMs,tick});
  await until(() => release);
  p.activity();
  release();
  await delay(80);
  assert.equal(ticks,1);
  await until(() => ticks === 2 && p.cursor().retryAt);
  first.close();
  p.watch({idleMs,tick});
  await delay(200);
  assert.equal(ticks,2);
  await until(() => ticks === 3 && p.cursor().completed);
});

test('startup catches up an interrupted evaluation, with two subscribers sharing its cursor', async t => {
  const p = fixture(t);
  const active = {id:randomUUID(),at:Date.now()-HOUR-1000,phase:'finish'};
  writeJSON(path.join(p.dir,'cadence.json'), {active});
  let ticks = 0;
  const tick = async () => { ticks++; await delay(60); return {job:'idle'}; };
  p.watch({tick});
  p.watch({tick});
  await until(() => p.cursor().completed);
  await delay(120);
  assert.equal(ticks,1);
});

test('a stopped scheduler ignores results from an obsolete external stage', async t => {
  const p = fixture(t);
  const workerFile = path.join(p.root,'addons/gdli_evolution/scheduler.js');
  fs.mkdirSync(path.dirname(workerFile),{recursive:true});
  fs.writeFileSync(workerFile,`
    const fs=require('node:fs'), path=require('node:path');
    const dir=path.join(process.argv[3],'.gdli/evolution');
    fs.writeFileSync(path.join(dir,'started'),'');
    const check=setInterval(()=>{if(fs.existsSync(path.join(dir,'release'))){
      clearInterval(check); console.log(JSON.stringify({job:'idle'}));
    }},20);
    setTimeout(()=>process.exit(1),7000).unref();
  `);
  p.activity(Date.now()-HOUR-1000);
  const child = spawn(process.execPath,[require.resolve('../addons/gdli_evolution/scheduler'),'watch',p.root],
    {stdio:['pipe','pipe','pipe'],windowsHide:true});
  const exited = once(child,'exit');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {output += chunk;});
  try {
    await until(() => fs.existsSync(path.join(p.dir,'started')));
    child.stdin.write('stop\n');
    await until(() => output.includes('stopped\n'));
    assert.equal(child.exitCode,null);
  } finally {
    fs.writeFileSync(path.join(p.dir,'release'),'');
    child.stdin.end();
    await exited;
  }
  assert.ok(p.cursor().completed);
});

test('owned scheduler shutdown cancels the real active evaluator tree before acknowledging stop', async t => {
  const p=fixture(t);
  for (const addon of ['godot_agent_cli','gdli_evolution']) {
    const source=path.resolve(__dirname,'../addons',addon);
    fs.cpSync(source,path.join(p.root,'addons',addon),{recursive:true,filter:file=>file!==path.join(source,'dist')});
  }
  fs.writeFileSync(path.join(p.root,'project.godot'),'[editor_plugins]\nenabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")\n');
  const runner=path.join(p.dir,'runner.cjs'), marker=path.join(p.dir,'running-pids.json');
  fs.writeFileSync(runner,`const fs=require('node:fs'),{spawn}=require('node:child_process');
    process.stdin.resume();const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    fs.writeFileSync(process.argv[2],JSON.stringify({parent:process.pid,pid:child.pid}));setInterval(()=>{},1000);`);
  writeJSON(path.join(p.dir,'config.json'),{minBursts:1,minThreads:1,runner:{command:process.execPath,args:[runner,marker]}});
  const at=new Date(Date.now()-HOUR-1000).toISOString(),id=randomUUID();
  const bucket=path.join(p.root,'.gdli/traces/events',at.slice(0,10),'development',at.slice(11,13));
  fs.mkdirSync(bucket,{recursive:true});
  writeJSON(path.join(bucket,id+'.json'),{id,at,source:'development',verb:'inspect',target:'game',outcome:'error',durationMs:1});
  p.activity(Date.parse(at));
  const child=spawn(process.execPath,[require.resolve('../addons/gdli_evolution/scheduler'),'watch',p.root],
    {stdio:['pipe','pipe','pipe'],windowsHide:true});
  const exited=once(child,'exit');
  let output='',errors='';
  child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
  child.stderr.setEncoding('utf8').on('data',chunk=>{errors+=chunk;});
  try {
    await until(()=>fs.existsSync(marker));
    const pid=JSON.parse(fs.readFileSync(marker));
    child.stdin.write('stop\n');
    await until(()=>output.includes('stopped\n'));
    assert.equal(isRunning(pid.parent),false);
    assert.equal(isRunning(pid.pid),false);
    child.stdin.end();
    await exited;
    assert.equal(child.exitCode,0,errors);
    const receipt=JSON.parse(fs.readFileSync(path.join(p.dir,'last-run.json')));
    assert.equal(receipt.job,'cancelled');
  } finally {
    if (child.exitCode===null) {child.stdin.end();await exited;}
  }
});

test('a stage delayed until after shutdown cannot adopt the new cancellation generation', async t => {
  const p=fixture(t);
  const stage=path.join(p.root,'addons/gdli_evolution/scheduler.js');
  fs.mkdirSync(path.dirname(stage),{recursive:true});
  fs.writeFileSync(stage,`const fs=require('node:fs'),path=require('node:path');
    const root=process.argv[3],generation=Number(process.argv[4]),dir=path.join(root,'.gdli/evolution');
    fs.writeFileSync(path.join(dir,'stage-generation'),String(generation));
    const timer=setInterval(async()=>{if(!fs.existsSync(path.join(dir,'release')))return;
      clearInterval(timer);
      const result=await require(${JSON.stringify(require.resolve('../addons/gdli_evolution/worker'))}).tick(root,{generation});
      fs.writeFileSync(path.join(dir,'late-result.json'),JSON.stringify(result));console.log(JSON.stringify(result));
    },20);setTimeout(()=>process.exit(1),8000).unref();`);
  p.activity(Date.now()-HOUR-1000);
  const child=spawn(process.execPath,[require.resolve('../addons/gdli_evolution/scheduler'),'watch',p.root],
    {stdio:['pipe','pipe','pipe'],windowsHide:true});
  const exited=once(child,'exit');
  let output='';
  child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
  try {
    await until(()=>fs.existsSync(path.join(p.dir,'stage-generation')));
    assert.equal(fs.readFileSync(path.join(p.dir,'stage-generation'),'utf8'),'0');
    child.stdin.write('stop\n');
    await until(()=>output.includes('stopped\n'));
    fs.writeFileSync(path.join(p.dir,'release'),'');
    child.stdin.end();
    await exited;
    assert.equal(JSON.parse(fs.readFileSync(path.join(p.dir,'late-result.json'))).job,'cancelled');
  } finally {
    if(child.exitCode===null){fs.writeFileSync(path.join(p.dir,'release'),'');child.stdin.end();await exited;}
  }
});

test('status distinguishes quiet time, backoff, running work and a disarmed cursor', t => {
  const p = fixture(t), file = path.join(p.dir, 'cadence.json');
  fs.writeFileSync(path.join(p.root,'project.godot'), 'config_version=5\n');
  assert.equal(cadenceStatus(p.root).status,'disabled');
  const module = path.join(p.root,'addons/gdli_evolution/gdli_module.gd');
  const project = path.join(p.root,'project.godot');
  fs.mkdirSync(path.dirname(module),{recursive:true});
  fs.writeFileSync(module,'extends RefCounted');
  fs.writeFileSync(project,'[editor_plugins]\nenabled=PackedStringArray("res://addons/gdli_evolution/plugin.cfg")\n');
  assert.equal(cadenceStatus(p.root).status,'awaiting-activity');
  const at = Date.now(), activity = {id:randomUUID(), at, phase:'finish'};
  writeJSON(path.join(p.dir,'activity.json'), activity);
  const quiet = cadenceStatus(p.root);
  assert.equal(quiet.status,'waiting-for-quiet');
  assert.equal(quiet.nextCheckAt,new Date(at + HOUR).toISOString());
  writeJSON(file,{active:activity,owner:process.pid});
  assert.equal(cadenceStatus(p.root).status,'running');
  const retryAt = at + 2 * HOUR;
  writeJSON(file,{active:activity,retryAt,reason:'retry fixture'});
  const retry = cadenceStatus(p.root);
  assert.equal(retry.status,'backoff');
  assert.equal(retry.reason,'retry fixture');
  assert.equal(retry.nextCheckAt,retry.retryAt);
  writeJSON(file,{completed:activity});
  const done = cadenceStatus(p.root);
  assert.equal(done.status,'caught-up');
  assert.equal(done.nextCheckAt,null);
  fs.writeFileSync(project,'[editor_plugins]\nenabled=PackedStringArray()\n');
  assert.equal(cadenceStatus(p.root).enabled,false);
  assert.equal(cadenceStatus(p.root).status,'disabled');
});
