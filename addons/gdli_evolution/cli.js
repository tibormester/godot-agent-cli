#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const {parseArgs} = require('node:util');

function projectRoot(start) {
  let dir = fs.realpathSync(start);
  while (!fs.existsSync(path.join(dir, 'project.godot'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Select a Godot project using --project DIR.');
    dir = parent;
  }
  return dir;
}
const usage = 'gdli-evolve start | tick | status [F-ID] | history F-ID | open F-ID | reopen F-ID --revision N --note TEXT | retry F-ID --revision N --note TEXT | retry E-PACKET-ID --note TEXT | approve F-ID --revision N --candidate SHA --note TEXT | reject F-ID --revision N --candidate SHA --note TEXT | stop | resume. Commands accept --project DIR.';
async function main(args) {
  const {positionals, values} = parseArgs({args, allowPositionals:true, options:{
    project:{type:'string'}, revision:{type:'string'}, candidate:{type:'string'}, note:{type:'string'}, help:{type:'boolean'}, json:{type:'boolean'}
  }});
  const [command = 'status', id] = positionals;
  if (command === 'help' || values.help) return {usage};
  const root = projectRoot(values.project || process.cwd());
  const installed = path.join(root, 'addons', 'gdli_evolution');
  if (!fs.existsSync(path.join(installed, 'worker.js'))) throw new Error('Install GDLI in this project with gdli install .');
  const core = path.join(root, 'addons', 'godot_agent_cli', 'cli', 'src');
  if (!['trace-finding-lock.js','trace-revision.js'].every(name => fs.existsSync(path.join(core, name)))) {
    throw new Error('Install the matching Godot Agent CLI add-on from this build. Evolution requires its versioned traces and finding lock.');
  }
  const lifecycle = require(path.join(installed, 'lifecycle.js'));
  const worker = require(path.join(installed, 'worker.js'));
  const controls = require(path.join(installed, 'controls.js'));
  const read = name => {
    const file = path.join(worker.folder(root), name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  if (command === 'tick' && !id) return worker.tick(root);
  if (command === 'start' && !id) return require(path.join(installed, 'listener.js')).start(root);
  if (command === 'stop' && !id) return require(path.join(installed, 'listener.js')).stop(root);
  if (command === 'resume' && !id) {
    const state = await controls.resume(root);
    return {...state, listener:await require(path.join(installed, 'listener.js')).start(root, {automatic:true})};
  }
  if (command === 'status' && id) return lifecycle.get(root,id);
  if (command === 'status') {
    const findings = lifecycle.list(root);
    const pending = findings.filter(item=>item.status==='awaiting-approval').map(item=>{
      const attempt=item.attempts.at(-1);
      return {findingId:item.id,revision:item.revision,baseRevision:attempt.baseRevision,candidateRevision:attempt.candidateRevision,
        reasons:attempt.delivery?.reasons || ['Legacy candidate needs a host delivery review'],
        approveCommand:'gdli-evolve approve ' + item.id + ' --revision ' + item.revision + ' --candidate ' + attempt.candidateRevision + ' --note "review reason"'};
    });
    const delivered = findings.flatMap(item=>item.attempts.filter(attempt=>attempt.landedAt).map(attempt=>({findingId:item.id,
      attempt:attempt.number,commit:attempt.projectRevision,baseRevision:attempt.baseRevision,landedAt:attempt.landedAt,status:attempt.status})));
    const jobs=path.join(worker.folder(root),'jobs');
    const operationalBlockers=fs.existsSync(jobs) ? fs.readdirSync(jobs,{withFileTypes:true}).filter(entry=>entry.isDirectory()).flatMap(entry=>{
      const file=path.join(jobs,entry.name,'retry.json');
      if (!fs.existsSync(file)) return [];
      const record=JSON.parse(fs.readFileSync(file,'utf8'));
      return record.exhausted ? [{jobId:entry.name,...record}] : [];
    }) : [];
    return {findings,pendingCount:pending.length,pending,delivered,operationalBlockers,
      warnings:[...(pending.length ? ['Evolution proposals are waiting for explicit approval'] : []),
        ...operationalBlockers.map(item=>item.jobId+': operational retries exhausted'),
        ...findings.filter(item=>['escalated','evaluation-error','drifted'].includes(item.status)).map(item=>item.id + ': ' + item.status)],
      cadence:require(path.join(installed,'scheduler.js')).cadenceStatus(root),
      controls:controls.snapshot(root), running:controls.running(root),
      budget:{limits:require(path.join(installed,'budgets.js')).limits(root),usage:require(path.join(installed,'budgets.js')).usage(root)},
      deliveryPolicy:require(path.join(installed,'policy.js')).readPolicy(root),
      lastRun:read('last-run.json'), alerts:read('alerts.json') || []};
  }
  if (command === 'history' && id) return lifecycle.history(root, id);
  if (command === 'open' && id) {
    const config=read('config.json') || {};
    return lifecycle.open(root,id,{maxAttempts:config.maxAttempts ?? 3,maxTotalAttempts:config.maxTotalAttempts,...config.monitoring});
  }
  if (command === 'reopen' && id && /^\d+$/.test(values.revision || '')) {
    return lifecycle.apply(root, id, Number(values.revision), {kind:'reopen', note:values.note});
  }
  if (['approve','reject'].includes(command) && id && /^\d+$/.test(values.revision || '') && values.candidate) {
    return worker[command](root,id,{revision:Number(values.revision),candidate:values.candidate,note:values.note});
  }
  if (command==='retry' && id && (/^E-[a-f0-9-]{36}$/.test(id) || /^\d+$/.test(values.revision || ''))) return worker.retry(root,id,{revision:values.revision===undefined ? undefined : Number(values.revision),note:values.note});
  throw new Error(usage);
}
if (require.main === module) main(process.argv.slice(2)).then(
  data => console.log(JSON.stringify(data)),
  error => { console.error(JSON.stringify({error:error.message})); process.exitCode = 1; }
);
module.exports = {main};
