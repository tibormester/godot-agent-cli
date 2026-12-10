const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {parseArgs} = require('node:util');
const {projectRoot} = require('../src/client');
const {printLine} = require('../src/format');

const HELP = `gdli benchmark · on-demand project checks and agent comparisons
  cases                         List saved benchmark cases
  case CASE                     Show a saved case
  save FILE                     Add or update a case from JSON
  verify CASE                   Check that a grader fails on the broken revision and passes on the fix
  compare CASE                  Run the same grader on two project revisions
  run CASE                      Compare agent repairs in fresh copies of the same starting project
  preview CASE --mode MODE      Resolve a request without executing it (verify, compare, or agent)
  status [RUN]                  List runs or show a saved result
  cancel RUN                    Request cancellation of a specific run

Compare options:
  --baseline REF --candidate REF        Project commits for a grader-only comparison
  --baseline-tool REF --candidate-tool REF
                                        GDLI builds, pinned Git refs or installed
  --baseline-prompt NAME --candidate-prompt NAME
                                        Named case prompts for agent comparisons
  --model ID --reasoning LEVEL          Settings shared by both agents
  --attempts N --timeout SECONDS        Repetitions per side and limit per execution step
  --godot PATH                          Godot executable to use
  --wait                                Wait for this request's result
  --project DIR --json                  Select project and structured output`;

const optionsByCommand = {
  help:[],
  cases:[],
  case:[],
  save:[],
  status:[],
  cancel:[],
  verify:['timeout', 'godot', 'wait'],
  compare:['baseline', 'candidate', 'baseline-tool', 'candidate-tool', 'attempts', 'timeout', 'godot', 'wait'],
  run:['baseline-tool', 'candidate-tool', 'baseline-prompt', 'candidate-prompt', 'model', 'reasoning', 'attempts', 'timeout', 'godot', 'wait'],
};
optionsByCommand.preview = ['mode', ...new Set([...optionsByCommand.compare, ...optionsByCommand.run].filter(name => name !== 'wait'))];

function request(id, mode, values) {
  const side = name => Object.fromEntries([
    ['projectRef', values[name]],
    ['toolRef', values[name + '-tool']],
    ['prompt', values[name + '-prompt']],
  ].filter(([, value]) => value !== undefined));
  const input = {caseId:id, mode, baseline:side('baseline'), candidate:side('candidate')};
  for (const key of ['model', 'reasoning', 'godot']) {
    if (values[key] !== undefined) input[key] = values[key];
  }
  for (const key of ['attempts', 'timeout']) {
    if (values[key] === undefined) continue;
    if (!/^\d+$/.test(values[key]) || !Number.isSafeInteger(Number(values[key])) || Number(values[key]) === 0) {
      throw new Error('--' + key + ' expects a positive integer.');
    }
    input[key] = Number(values[key]);
  }
  return input;
}

function runLine(record) {
  return record.id + ' · ' + record.status +
    (record.passed === undefined ? '' : record.passed ? ' · checks passed' : ' · checks failed') +
    (record.error ? '\n' + record.error : '') +
    (record.cleanupError ? '\nCleanup: ' + record.cleanupError : '');
}

async function run(args) {
  if (args.includes('--help')) args = ['help', ...args.filter(arg => arg === '--json')];
  const [command = 'help', ...rest] = args;
  if (!Object.hasOwn(optionsByCommand, command)) throw new Error('Unknown benchmark command. Run gdli benchmark help.');
  const options = {json:{type:'boolean'}, project:{type:'string'}};
  for (const name of optionsByCommand[command]) options[name] = {type:name === 'wait' ? 'boolean' : 'string'};
  const {positionals, values} = parseArgs({args:rest, options, allowPositionals:true});
  const id = positionals[0];
  const needsArgument = ['case', 'save', 'cancel', 'verify', 'compare', 'run', 'preview'].includes(command);
  const max = needsArgument || command === 'status' ? 1 : 0;
  if (positionals.length > max || (needsArgument && !id)) throw new Error('Check the arguments in gdli benchmark help.');
  const display = (line, data) => printLine(line, values.json, data);
  if (command === 'help') {
    display(HELP, {help:HELP});
    return 0;
  }

  const root = projectRoot(values.project);
  if (!fs.existsSync(path.join(root, 'project.godot'))) throw new Error('Run in a Godot project or pass --project DIR.');
  const jobs = require('./jobs');
  if (command === 'cases') {
    const cases = jobs.listCases(root);
    display(cases.map(item => item.id + ' · ' + item.title).join('\n') || 'No benchmark cases yet.', {cases});
  } else if (command === 'case' || command === 'save') {
    const item = command === 'save' ? jobs.saveCase(root, JSON.parse(fs.readFileSync(id, 'utf8'))) : jobs.getCase(root, id);
    display(command === 'save' ? 'Saved benchmark case ' + item.id + '.' : JSON.stringify(item, null, 2), item);
  } else if (command === 'status') {
    if (id) {
      const record = jobs.getRun(root, id);
      display(runLine(record), record);
    } else {
      const runs = jobs.listRuns(root);
      display(runs.map(runLine).join('\n') || 'No benchmark runs yet.', {runs});
    }
  } else if (command === 'cancel') {
    const record = await jobs.cancel(root, id);
    display(runLine(record) + (record.cancellationRequested ? ' · cancellation requested' : ''), record);
  } else if (command === 'preview') {
    if (!['verify', 'compare', 'agent'].includes(values.mode)) throw new Error('Choose --mode verify, compare, or agent.');
    const result = jobs.preview(root, request(id, values.mode, values));
    display(JSON.stringify(result.plan, null, 2), result);
  } else {
    let record = await jobs.submit(root, request(id, command === 'run' ? 'agent' : command, values));
    if (values.wait) {
      while (record.status === 'queued' || record.status === 'running') {
        await delay(200);
        record = jobs.getRun(root, record.id);
      }
    }
    display(runLine(record), record);
    if (record.passed === false || ['failed', 'interrupted', 'cancelled'].includes(record.status)) return 1;
  }
  return 0;
}

module.exports = {run};
