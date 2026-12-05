const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {configuration} = require('./budgets');
const {writeJSON} = require('./runtime-state');
const {withModeLock} = require('../godot_agent_cli/cli/src/processes');

const stages = Object.freeze({investigate:'Investigation',acceptance:'Acceptance criteria',propose:'Proposal design and implementation',
  check:'Independent review',reconcile:'Integration verification',judge:'Prediction judgment'});
const harnesses = Object.freeze({codex:'Codex',claude:'Claude Code',opencode:'OpenCode',pi:'Pi'});
const policy = Object.freeze({investigate:{model:'gpt-6.2-sol',reasoning:'high'},acceptance:{model:'gpt-6.2-sol',reasoning:'high'},
  propose:{model:'gpt-6.2-astra',reasoning:'high'},check:{model:'gpt-6.2-sol',reasoning:'high'},
  reconcile:{model:'gpt-6.2-sol',reasoning:'medium'},judge:{model:'gpt-6-luna',reasoning:'low'}});
const efforts = Object.freeze({codex:['minimal','low','medium','high','xhigh','max','ultra'],
  claude:['low','medium','high','xhigh','max'],pi:['off','minimal','low','medium','high','xhigh','max']});
const object = value => value && typeof value==='object' && !Array.isArray(value);
function selection(value) {
  if (!object(value) || Object.keys(value).some(key=>!['harness','model','reasoning'].includes(key))) throw new Error('Evaluator selections accept harness, model and reasoning');
  if (value.harness!==undefined && !Object.hasOwn(harnesses,value.harness)) throw new Error('Choose Codex, Claude Code, OpenCode or Pi');
  for (const key of ['model','reasoning']) if (value[key]!==undefined && value[key]!==null &&
      (typeof value[key]!=='string' || !value[key].trim() || value[key].length>200 || /[\x00-\x20\x7f]/.test(value[key]) || value[key].startsWith('-'))) {
    throw new Error('Invalid evaluator '+key);
  }
  return {...value};
}
function validate(input={}) {
  if (!object(input) || Object.keys(input).some(key=>!['defaults','stages'].includes(key))) throw new Error('Evaluators require defaults and per-stage selections');
  const defaults=selection(input.defaults || {}), overrides=input.stages || {};
  if (!object(overrides) || Object.keys(overrides).some(stage=>!Object.hasOwn(stages,stage))) throw new Error('Unknown evaluator stage');
  const config={defaults,stages:Object.fromEntries(Object.entries(overrides).map(([stage,value])=>[stage,selection(value)]))};
  for (const stage of Object.keys(stages)) resolve(config,stage);
  return config;
}
function resolve(config,stage) {
  if (!Object.hasOwn(stages,stage)) throw new Error('Unknown evaluator stage: '+stage);
  const defaults=config.defaults || {}, override=config.stages?.[stage] || {};
  const harness=override.harness || defaults.harness || 'codex';
  // Model IDs and reasoning variants belong to their harness/provider. Changing
  // harness does not accidentally forward a Codex model ID to another CLI.
  const inherited=override.harness && override.harness!==(defaults.harness || 'codex') ? {} : defaults;
  const result={harness,model:null,reasoning:null,...(harness==='codex' ? policy[stage] : {}),...inherited,...override};
  if (result.reasoning && efforts[harness] && !efforts[harness].includes(result.reasoning)) throw new Error(harnesses[harness]+' does not support reasoning '+result.reasoning);
  if (harness==='opencode' && result.model && !result.model.includes('/')) throw new Error('OpenCode models use provider/model format');
  if (harness==='opencode' && result.reasoning && !result.model) throw new Error('Set an explicit provider/model when choosing an OpenCode reasoning variant');
  return result;
}
function settings(root) { return validate(root ? configuration(root).config.evaluators : {}); }
function executable(harness) { return harness==='codex' ? process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex' : harness==='claude' ? 'claude' : harness; }
function fingerprint(harness,cwd) {
  const home=os.homedir(), files={codex:[path.join(process.env.CODEX_HOME || path.join(home,'.codex'),'config.toml')],
    claude:[path.join(home,'.claude','settings.json')],opencode:[path.join(process.env.XDG_CONFIG_HOME || path.join(home,'.config'),'opencode','opencode.json'),path.join(process.env.XDG_CONFIG_HOME || path.join(home,'.config'),'opencode','opencode.jsonc')],
    pi:[path.join(process.env.PI_CODING_AGENT_DIR || path.join(home,'.pi/agent'),'settings.json'),path.join(process.env.PI_CODING_AGENT_DIR || path.join(home,'.pi/agent'),'models.json')]}[harness] || [];
  for (let dir=cwd;dir;dir=path.dirname(dir)===dir ? null : path.dirname(dir)) for (const name of {
    codex:['.codex/config.toml'],claude:['.claude/settings.json','.claude/settings.local.json'],
    opencode:['opencode.json','opencode.jsonc','.opencode/opencode.json','.opencode/opencode.jsonc'],pi:['.pi/settings.json']}[harness] || []) files.push(path.join(dir,name));
  const hash=createHash('sha256');
  for (const file of new Set(files)) {hash.update(file);try{hash.update(fs.readFileSync(file));}catch(error){if(error.code!=='ENOENT')throw error;}}
  return hash.digest('hex');
}
function available(harness) {
  const command=executable(harness);
  const candidates=path.isAbsolute(command) ? [command] : (process.env.PATH || '').split(path.delimiter).flatMap(dir=>
    (process.platform==='win32' ? ['',...(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';')] : ['']).map(ext=>path.join(dir,command+ext)));
  return candidates.some(file=>{try {fs.accessSync(file,fs.constants.X_OK);return fs.statSync(file).isFile();}catch{return false;}});
}
async function save(root,input) {
  const bad=message=>Object.assign(new Error(message),{statusCode:400});
  if (!object(input) || !object(input.evaluators) || Object.keys(input).some(key=>!['revision','evaluators','sandbox'].includes(key)) || !/^[a-f0-9]{64}$/.test(input.revision || '')) throw bad('Supply the current settings revision and evaluator selections');
  let next, access;
  try {
    next=validate(input.evaluators);
    access=require('./execution').settings(null,input.sandbox===null ? {} : {sandbox:input.sandbox});
    if (input.sandbox===undefined) throw new Error('Choose execution access');
    for (const stage of Object.keys(stages)) {
      const chosen=resolve(next,stage), mode=require('./execution').sandbox(stage,access);
      if (!['codex','claude'].includes(chosen.harness) && mode==='workspace-write') throw new Error(harnesses[chosen.harness]+' requires read-only or explicit full access for '+stages[stage]);
    }
  } catch(error) {throw bad(error.message);}
  return withModeLock(root,'control','evolution',()=>{
    const current=configuration(root);
    if (current.revision!==input.revision) throw Object.assign(new Error('Evolution settings changed. Reload before saving.'),{statusCode:409});
    writeJSON(path.join(root,'.gdli/evolution/config.json'),{...current.config,evaluators:next,execution:access});
    return {...configuration(root),config:undefined,evaluators:next,sandbox:access.sandbox || null};
  });
}
module.exports={stages,harnesses,policy,efforts,validate,resolve,settings,executable,available,fingerprint,save};
