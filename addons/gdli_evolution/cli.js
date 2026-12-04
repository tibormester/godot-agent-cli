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
const usage = 'gdli-evolve tick | status [F-ID] | history F-ID | open F-ID | reopen F-ID --revision N --note TEXT. Commands accept --project DIR.';
async function main(args) {
  const {positionals, values} = parseArgs({args, allowPositionals:true, options:{
    project:{type:'string'}, revision:{type:'string'}, note:{type:'string'}, help:{type:'boolean'}, json:{type:'boolean'}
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
  const read = name => {
    const file = path.join(worker.folder(root), name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  if (command === 'tick' && !id) return worker.tick(root);
  if (command === 'status') return id ? lifecycle.get(root, id) :
    {findings:lifecycle.list(root), cadence:require(path.join(installed,'scheduler.js')).cadenceStatus(root),
      lastRun:read('last-run.json'), alerts:read('alerts.json') || []};
  if (command === 'history' && id) return lifecycle.history(root, id);
  if (command === 'open' && id) return lifecycle.open(root, id, {maxAttempts:read('config.json')?.maxAttempts ?? 3});
  if (command === 'reopen' && id && /^\d+$/.test(values.revision || '')) {
    return lifecycle.apply(root, id, Number(values.revision), {kind:'reopen', note:values.note});
  }
  throw new Error(usage);
}
if (require.main === module) main(process.argv.slice(2)).then(
  data => console.log(JSON.stringify(data)),
  error => { console.error(JSON.stringify({error:error.message})); process.exitCode = 1; }
);
module.exports = {main};
