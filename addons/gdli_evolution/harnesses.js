// Harness-specific CLI protocols stay here; lifecycle, cancellation, budgets and
// acceptance validation remain shared and never trust a harness to deliver Git.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const execution = require('./execution');
const evaluators = require('./evaluators');
const versions=new Map();
function version(harness) {
  const command=evaluators.executable(harness);
  if(!versions.has(command)) {
    const result=spawnSync(command,['--version'],{encoding:'utf8',windowsHide:true,timeout:5000,maxBuffer:65536});
    const match=/\b(\d+)\.(\d+)\.(\d+)\b/.exec(result.stdout || '');
    if(result.status!==0 || !match)throw new Error('Unable to verify '+evaluators.harnesses[harness]+' version. Install or update its CLI.');
    versions.set(command,match.slice(1).map(Number));
  }
  return versions.get(command);
}
function checkCapability(selection,mode) {
  if(selection.harness==='opencode')return version('opencode').join('.');
  if(selection.harness!=='claude' || mode!=='workspace-write')return;
  if(process.platform==='win32')throw new Error('Claude Code workspace sandbox requires macOS, Linux or WSL2.');
  const value=version('claude'), compatible=value[0]>2 || value[0]===2 && (value[1]>1 || value[1]===1 && value[2]>=285);
  if(!compatible)throw new Error('Claude Code '+value.join('.')+' needs an update to 2.1.285 or newer for enforced workspace sandboxing.');
  return value.join('.');
}

function launch(job,selection,access,jobDir,judgeSchema,cliVersion) {
  const {harness,model,reasoning}=selection, judge=job.stage==='judge', mode=execution.sandbox(job.stage,access);
  if (!['codex','claude'].includes(harness) && mode==='workspace-write') throw new Error(evaluators.harnesses[harness]+' cannot enforce a workspace sandbox. Choose read-only or explicitly enable full access in evaluator settings.');
  const lastMessage=path.join(jobDir,'last-message.txt'), env={};
  let args;
  if (harness==='codex') {
    args=execution.args(job.stage,access,lastMessage);
    if (model) args.push('--model',model);
    if (reasoning) args.push('-c','model_reasoning_effort='+JSON.stringify(reasoning));
    if (judge) {
      const schema=path.join(jobDir,'judgment-schema.json');fs.writeFileSync(schema,JSON.stringify(judgeSchema));
      args.push('--skip-git-repo-check','--ephemeral','--output-schema',schema);
    }
    if (['check','reconcile'].includes(job.stage) && job.baselineCwd) args.push('--add-dir',job.baselineCwd);
    args.push('-');
  } else if (harness==='claude') {
    const settings={disableAllHooks:true,...(mode==='workspace-write' && {sandbox:{enabled:true,failIfUnavailable:true,
      allowUnsandboxedCommands:false,autoAllowBashIfSandboxed:true,excludedCommands:[],
      filesystem:{allowWrite:[job.cwd,...(job.baselineCwd ? [job.baselineCwd] : [])]}}})};
    args=['--print','--output-format','json','--disable-slash-commands','--strict-mcp-config',
      '--mcp-config','{"mcpServers":{}}','--settings',JSON.stringify(settings)];
    if (model) args.push('--model',model);
    if (reasoning) args.push('--effort',reasoning);
    if (judge) args.push('--permission-mode','dontAsk','--tools','','--json-schema',JSON.stringify(judgeSchema),'--no-session-persistence');
    else if (mode==='read-only') args.push('--permission-mode','dontAsk','--tools','Read,Glob,Grep','--allowedTools','Read,Glob,Grep');
    else if (mode==='workspace-write') args.push('--permission-mode','dontAsk','--setting-sources','','--tools','Bash,Read,Glob,Grep','--allowedTools','Read,Glob,Grep');
    else args.push('--dangerously-skip-permissions');
    if (!judge && job.baselineCwd) args.push('--add-dir',job.baselineCwd);
    // Do not make nested runs inherit another Claude session's identity.
    env.CLAUDECODE=undefined;env.CLAUDE_CODE_SESSION_ID=undefined;
  } else if (harness==='opencode') {
    const v2=Number(cliVersion?.split('.')[0] || 1)>=2;
    args=['run','--format','json',v2 ? '--standalone' : '--pure','--agent','gdli-evolution'];
    if (model) args.push('--model',v2 && reasoning ? model.split('#')[0]+'#'+reasoning : model);
    if (reasoning && !v2) args.push('--variant',reasoning);
    const permission=judge ? {'*':'deny'} : mode==='read-only' ? {'*':'deny',read:'allow',glob:'allow',grep:'allow',list:'allow',external_directory:'allow'} : {'*':'allow'};
    env.OPENCODE_CONFIG_CONTENT=JSON.stringify(v2 ? {share:'disabled',
      agents:{'gdli-evolution':{mode:'primary',description:'GDLI isolated evaluator',permissions:Object.entries(permission).filter(([action])=>action!=='list').map(([action,effect])=>({action,resource:'*',effect}))}},
      policies:['plugin.use','mcp.use','skill.use',...(judge ? ['tool.use'] : [])].map(action=>({action,resource:'*',effect:'deny'}))} :
      {share:'disabled',autoupdate:false,agent:{'gdli-evolution':{mode:'primary',description:'GDLI isolated evaluator',permission}}});
    if (mode==='danger-full-access') args.push('--dangerously-skip-permissions');
  } else if (harness==='pi') {
    args=['--print','--mode','json','--no-extensions','--no-skills','--no-prompt-templates','--no-themes'];
    if (model) args.push('--model',model);
    if (reasoning) args.push('--thinking',reasoning);
    if (judge) args.push('--no-tools','--no-session','--no-context-files');
    else if (mode==='read-only') args.push('--tools','read,grep,find,ls');
  } else throw new Error('Unknown evaluator harness');
  return {command:evaluators.executable(harness),args,env,lastMessage,selection:{...selection,sandbox:mode}};
}

function object(text) {
  const trimmed=text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/,'$1').trim();
  const value=JSON.parse(trimmed);
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new Error('Evaluator must return a JSON object');
  return value;
}
function decode(harness,stdout,lastMessage) {
  if (harness==='codex') return {response:object(fs.readFileSync(lastMessage,'utf8'))};
  if (harness==='claude') {
    const result=object(stdout);
    if (result.is_error || result.subtype?.startsWith('error')) throw new Error('Claude Code failed: '+(result.result || result.errors?.join('; ') || result.subtype));
    const response=result.structured_output || object(result.result || '');
    return {response,observedModels:Object.keys(result.modelUsage || {})};
  }
  const events=stdout.split(/\r?\n/).filter(line=>line.trim()).map(line=>JSON.parse(line));
  if (harness==='pi') {
    const messages=events.filter(e=>e.type==='message_end' && e.message?.role==='assistant').map(e=>e.message);
    const final=messages.at(-1);
    if (!final || final.stopReason && final.stopReason!=='stop') throw new Error('Pi failed: '+(final?.errorMessage || 'No completed assistant response'));
    const text=final.content?.filter(part=>part.type==='text').map(part=>part.text).join('') || '';
    return {response:object(text),observedModels:final.model ? [final.provider ? final.provider+'/'+final.model : final.model] : []};
  }
  let text='';
  for (const event of events) {
    if (event.type==='error') throw new Error('OpenCode failed: '+(event.error?.data?.message || event.error?.message || 'Unknown error'));
    if (event.type==='step_start') text='';
    if (event.type==='text') text+=event.part?.text || '';
  }
  return {response:object(text)};
}
module.exports={launch,decode,object,checkCapability};
