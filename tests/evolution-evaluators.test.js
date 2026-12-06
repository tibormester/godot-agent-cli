const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'),path=require('node:path');
const api=require('../addons/gdli_evolution/evaluators'), harnesses=require('../addons/gdli_evolution/harnesses');
const {evaluate}=require('../addons/gdli_evolution/evaluator'), budgets=require('../addons/gdli_evolution/budgets');
const {writeJSON}=require('../addons/gdli_evolution/runtime-state');
const {startDashboard}=require('../addons/godot_agent_cli/cli/src/trace-dashboard');
function fixture(t) {const root=fs.mkdtempSync(path.join(os.tmpdir(),'gdli-evaluators-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));fs.writeFileSync(path.join(root,'project.godot'),'config_version=5');return root;}

test('stage policy applies explicit Codex defaults and preserves inheritance and native selections',()=>{
 const config=api.validate();
 assert.deepEqual(api.resolve(config,'judge'),{harness:'codex',model:'gpt-6-luna',reasoning:'low'});
 assert.deepEqual(api.resolve(config,'propose'),{harness:'codex',model:'gpt-6.2-astra',reasoning:'high'});
 const changed=api.validate({defaults:{harness:'codex',model:'custom-sol',reasoning:'medium'},stages:{judge:{model:null,reasoning:null},propose:{harness:'claude'}}});
 assert.equal(api.resolve(changed,'check').model,'custom-sol');
 assert.deepEqual(api.resolve(changed,'propose'),{harness:'claude',model:null,reasoning:null});
 assert.deepEqual(api.resolve(changed,'judge'),{harness:'codex',model:null,reasoning:null});
 for(const harness of ['claude','pi','opencode'])assert.equal(api.resolve(api.validate({defaults:{harness}}),'propose').model,null);
 assert.throws(()=>api.validate({stages:{invented:{}}}),/Unknown/);
 assert.throws(()=>api.validate({defaults:{harness:'claude',reasoning:'ultra'}}),/does not support/);
 assert.throws(()=>api.validate({defaults:{harness:'opencode',model:'gpt'}}),/provider\/model/);
 assert.throws(()=>api.validate({defaults:{model:'--unsafe'}}),/Invalid/);
 assert.throws(()=>api.validate({defaults:{command:'malicious'}}),/accept/);
});

test('harness adapters pass models and efforts explicitly and never silently broaden access',t=>{
 const root=fixture(t), schema={type:'object'}, job={stage:'check',cwd:root,baselineCwd:root+'-baseline'};
 for(const [harness,model,reasoning,flag]of [['codex','gpt-6.2-sol','high','model_reasoning_effort="high"'],['claude','sonnet','high','--effort'],['opencode','openai/gpt-6.2-sol','medium','--variant'],['pi','openai/gpt-6.2-sol','low','--thinking']]){
  const launch=harnesses.launch(job,{harness,model,reasoning},{sandbox:'danger-full-access'},root,schema);
  assert.ok(launch.args.includes(model));assert.ok(launch.args.includes(flag));
  assert.equal(launch.selection.sandbox,'danger-full-access');
  if(!['codex','claude'].includes(harness))assert.throws(()=>harnesses.launch(job,{harness},{},root,schema),/workspace sandbox/);
  if(harness==='claude') {
   const sandboxed=harnesses.launch(job,{harness},{},root,schema);
   const settings=JSON.parse(sandboxed.args[sandboxed.args.indexOf('--settings')+1]);
   assert.equal(settings.sandbox.failIfUnavailable,true);assert.equal(settings.sandbox.allowUnsandboxedCommands,false);
   assert.equal(sandboxed.args[sandboxed.args.indexOf('--tools')+1],'Bash,Read,Glob,Grep');
  }
  const judge=harnesses.launch({...job,stage:'judge'},{harness,model,reasoning},{sandbox:'danger-full-access'},root,schema);
  assert.equal(judge.selection.sandbox,'read-only');
  assert.ok(!judge.args.includes('--dangerously-skip-permissions'));assert.ok(!judge.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  if(harness==='claude')assert.equal(judge.args[judge.args.indexOf('--tools')+1],'');
  if(harness==='opencode')assert.deepEqual(JSON.parse(judge.env.OPENCODE_CONFIG_CONTENT).agent['gdli-evolution'].permission,{'*':'deny'});
  if(harness==='pi')assert.ok(judge.args.includes('--no-tools') && judge.args.includes('--no-extensions'));
 }
});

test('harness protocols accept only final structured responses and surface harness errors',t=>{
 const root=fixture(t), output={outcome:'insufficient',rationale:'Need events',eventIds:[]};
 const file=path.join(root,'result');fs.writeFileSync(file,JSON.stringify(output));
 assert.deepEqual(harnesses.decode('codex','',file).response,output);
 assert.deepEqual(harnesses.decode('claude',JSON.stringify({type:'result',is_error:false,result:JSON.stringify(output),modelUsage:{'claude-sonnet':{}}})).observedModels,['claude-sonnet']);
 assert.deepEqual(harnesses.decode('claude',JSON.stringify({structured_output:output})).response,output);
 assert.throws(()=>harnesses.decode('claude',JSON.stringify({is_error:true,result:'Authentication failed'})),/Authentication failed/);
 const pi=[{type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Intermediate prose'}]}},{type:'message_end',message:{role:'assistant',provider:'openai',model:'small',stopReason:'stop',content:[{type:'thinking',thinking:'Do not expose this'},{type:'text',text:JSON.stringify(output)}]}}].map(JSON.stringify).join('\n');
 assert.deepEqual(harnesses.decode('pi',pi),{response:output,observedModels:['openai/small']});
 assert.throws(()=>harnesses.decode('pi',JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'Provider error'}})),/Provider error/);
 const opencode=[{type:'step_start'},{type:'text',part:{text:'Intermediate'}},{type:'step_finish'},{type:'step_start'},{type:'text',part:{text:JSON.stringify(output)}}].map(JSON.stringify).join('\n');
 assert.deepEqual(harnesses.decode('opencode',opencode).response,output);
 assert.throws(()=>harnesses.decode('opencode',JSON.stringify({type:'error',error:{data:{message:'Invalid model'}}})),/Invalid model/);
 assert.throws(()=>harnesses.object('[{}]'),/JSON object/);
});

test('model changes invalidate cached work and invocation receipts keep the original run settings',async t=>{
 const root=fixture(t), cli=path.join(root,'fake-codex'), configFile=path.join(root,'.gdli/evolution/config.json');
 if(process.platform==='win32'){t.skip('POSIX executable fixture');return;}
 fs.writeFileSync(cli,'#!/usr/bin/env node\n'+`const fs=require('fs');process.stdin.resume();process.stdin.on('end',()=>{fs.writeFileSync(process.argv[process.argv.indexOf('-o')+1],JSON.stringify({findings:[]}));});`);fs.chmodSync(cli,0o755);
 const before=process.env.CODEX_APP_RUNTIME_CLI_PATH;process.env.CODEX_APP_RUNTIME_CLI_PATH=cli;t.after(()=>{if(before===undefined)delete process.env.CODEX_APP_RUNTIME_CLI_PATH;else process.env.CODEX_APP_RUNTIME_CLI_PATH=before;});
 const job={stage:'investigate',cwd:root,projectRoot:root},dir=path.join(root,'.gdli/evolution/jobs/test');
 const run=()=>evaluate(job,null,dir,{root,generation:0});
 await run();await run();assert.equal(budgets.usage(root).jobs,1);
 writeJSON(configFile,{evaluators:{defaults:{model:'another-model',reasoning:'medium'}}});
 await run();assert.equal(budgets.usage(root).jobs,2);
 const receipt=JSON.parse(fs.readFileSync(path.join(dir,'invocation.json')));
 assert.equal(receipt.model,'another-model');assert.equal(receipt.reasoning,'medium');assert.equal(receipt.status,'completed');
 assert.equal(fs.readdirSync(path.join(dir,'runs')).length,2);
 fs.mkdirSync(path.join(root,'.codex'),{recursive:true});fs.writeFileSync(path.join(root,'.codex/config.toml'),'model="new-default"');
 await run();assert.equal(budgets.usage(root).jobs,3);
});

test('settings endpoint is authenticated, preserves unrelated config and rejects stale or unsafe saves',async t=>{
 const root=fixture(t),dir=path.join(root,'addons/gdli_evolution');fs.mkdirSync(path.dirname(dir),{recursive:true});
 fs.cpSync(path.resolve('addons/gdli_evolution'),dir,{recursive:true});fs.symlinkSync(path.resolve('addons/godot_agent_cli'),path.join(root,'addons/godot_agent_cli'),process.platform==='win32'?'junction':'dir');
 const config={limits:{maxJobsPerDay:null},delivery:{mode:'review'},minBursts:31};writeJSON(path.join(root,'.gdli/evolution/config.json'),config);
 const dashboard=await startDashboard(root,{port:0});t.after(dashboard.close);
 const html=await(await fetch(dashboard.url+'evolution')).text(), token=html.match(/data-token="([a-f0-9]{64})"/)[1];
 assert.match(html,/Evaluator models and harnesses/);assert.match(html,/gpt-6.2-astra/);assert.match(html,/Claude Code/);
 assert.equal((await fetch(dashboard.url+'assets/dashboard-evaluator-settings.js')).status,200);
 const origin=new URL(dashboard.url).origin, revision=budgets.configuration(root).revision;
 const body={revision,evaluators:{defaults:{harness:'codex'},stages:{judge:{harness:'pi',model:'provider/small',reasoning:'low'}}},sandbox:'danger-full-access'};
 const post=(data,auth=true)=>fetch(dashboard.url+'evolution/evaluators',{method:'POST',headers:{'Content-Type':'application/json',...(auth ? {Origin:origin,'X-GDLI-Console':token} : {})},body:JSON.stringify(data)});
 assert.equal((await post(body,false)).status,403);
 assert.equal((await post({...body,evaluators:{defaults:{harness:'pi'}},sandbox:'workspace-write'})).status,400);
 assert.equal((await post({...body,command:'evil'})).status,400);
 const response=await post(body);assert.equal(response.status,200);
 const saved=budgets.configuration(root).config;assert.deepEqual(saved.delivery,config.delivery);assert.deepEqual(saved.limits,config.limits);assert.equal(saved.minBursts,31);
 assert.equal(saved.evaluators.stages.judge.harness,'pi');assert.equal((await post(body)).status,409);
});

test('OpenCode v2 uses its private server, current permission schema and model variants',t=>{
 const root=fixture(t), launch=harnesses.launch({stage:'judge',cwd:root},{harness:'opencode',model:'openai/small',reasoning:'low'},{},root,{},'2.4.5');
 assert.ok(launch.args.includes('--standalone'));assert.ok(!launch.args.includes('--pure'));assert.ok(!launch.args.includes('--variant'));
 assert.ok(launch.args.includes('openai/small#low'));
 const config=JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
 assert.deepEqual(config.agents['gdli-evolution'].permissions,[{action:'*',resource:'*',effect:'deny'}]);
 assert.ok(config.policies.some(p=>p.action==='tool.use' && p.effect==='deny'));
});

test('all built-in harnesses run through the shared evaluator protocol and preserve their receipts',async t=>{
 if(process.platform==='win32'){t.skip('POSIX executable fixtures');return;}
 const root=fixture(t), before=process.env.PATH, bin=path.join(root,'bin');fs.mkdirSync(bin);
 process.env.PATH=bin+path.delimiter+before;t.after(()=>{process.env.PATH=before;});
 for(const harness of ['claude','opencode','pi']) {
  const cli=path.join(bin,harness);
  fs.writeFileSync(cli,'#!/usr/bin/env node\n'+`
   const fs=require('fs');if(process.argv.includes('--version')){console.log(${JSON.stringify(harness==='claude' ? '2.1.337' : harness==='opencode' ? '2.4.5' : '0.80.8')});process.exit(0);}
   let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{
    fs.writeFileSync(${JSON.stringify(path.join(root,harness+'-input.json'))},JSON.stringify({args:process.argv.slice(2),input,harness:process.env.GDLI_HARNESS}));
    const result={outcome:'insufficient',rationale:'No evidence yet',eventIds:[]};
    if(${JSON.stringify(harness)}==='claude')console.log(JSON.stringify({is_error:false,structured_output:result,modelUsage:{'test-model':{}}}));
    if(${JSON.stringify(harness)}==='pi')console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',model:'test-model',content:[{type:'text',text:JSON.stringify(result)}]}}));
    if(${JSON.stringify(harness)}==='opencode'){console.log(JSON.stringify({type:'step_start'}));console.log(JSON.stringify({type:'text',part:{text:JSON.stringify(result)}}));}
   });`);fs.chmodSync(cli,0o755);
  writeJSON(path.join(root,'.gdli/evolution/config.json'),{evaluators:{defaults:{harness}},execution:{sandbox:'danger-full-access'}});
  const dir=path.join(root,'.gdli/evolution/jobs',harness);
  const response=await evaluate({stage:'judge',cwd:root,projectRoot:root},null,dir,{root,generation:0});
  assert.equal(response.outcome,'insufficient');
  const capture=JSON.parse(fs.readFileSync(path.join(root,harness+'-input.json')));
  assert.match(capture.input,/Use only the supplied evidence/);assert.equal(capture.harness,harness);
  const receipt=JSON.parse(fs.readFileSync(path.join(dir,'invocation.json')));
  assert.equal(receipt.harness,harness);assert.equal(receipt.sandbox,'read-only');assert.equal(receipt.status,'completed');
  if(harness==='opencode')assert.equal(receipt.cliVersion,'2.4.5');
 }
});

test('old Claude versions fail before spending an evaluator allowance for workspace execution',async t=>{
 if(process.platform==='win32'){t.skip('POSIX executable fixture');return;}
 const root=fixture(t),bin=path.join(root,'bin'),before=process.env.PATH;fs.mkdirSync(bin);
 fs.writeFileSync(path.join(bin,'claude'),'#!/usr/bin/env node\nconsole.log("2.1.176 (Claude Code)");');fs.chmodSync(path.join(bin,'claude'),0o755);
 process.env.PATH=bin+path.delimiter+before;t.after(()=>{process.env.PATH=before;});
 writeJSON(path.join(root,'.gdli/evolution/config.json'),{evaluators:{defaults:{harness:'claude'}}});
 await assert.rejects(evaluate({stage:'propose',cwd:root,projectRoot:root},null,path.join(root,'job'),{root,generation:0}),/needs an update to 2.1.285/);
 assert.equal(budgets.usage(root).jobs,0);
});
