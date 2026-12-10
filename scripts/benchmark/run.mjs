import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import launch from '../../addons/godot_agent_cli/cli/src/launch.js';
import processes from '../../addons/godot_agent_cli/cli/src/processes.js';
import { assertToolFree, cli, inject, installGdli, prepareArena, suites } from './cases.mjs';
import { prepareVisual } from './elemental/visual.mjs';
import { collectEvidence } from './evidence.mjs';
import { agentMetrics, tokenUsage } from './metrics.mjs';
import { openEditor, run, runAgent, stop } from './process.mjs';
import { scoredOutcomes, writeDashboard, writeReport } from './report.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const harness = fileURLToPath(new URL('./', import.meta.url));
const modes = ['shell', 'gdli', 'elemental', 'computer-use', 'orebron'];
const reasoningLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const usesGdli = mode => mode === 'gdli' || mode === 'elemental';
const gdliStartup = 'addons/godot_agent_cli/cli/README.md';
const orebronStartup = '.benchmark/orebron-startup.md';

const help = `Usage: npm run benchmark -- [options]
  --verify                    Verify both healthy and broken fixtures without model calls
  --modes shell,gdli          Select from ${modes.join(', ')}
  --suite arena|elemental|all Select one suite or run both in one report
  --project PATH              Elemental Delivery Git checkout (defaults to ../GameDevJam)
  --revision REV              Elemental Delivery source revision (default HEAD)
  --cases ID,ID               Arena: ${Object.keys(suites.arena.cases).join(', ')}
                              Elemental: ${Object.keys(suites.elemental.cases).join(', ')}
  --category one-line|visual  Filter to one category (default all)
  --attempts 1                Attempts per case and mode
  --retries 2                 Fresh reruns per technical failure (zero disables retries)
  --model gpt-5.6-luna        Codex model for all attempts
  --reasoning low            One or more model-supported levels, e.g. low,medium
  --timeout 120               Seconds per agent attempt
  --visual-timeout SECONDS    Override the deadline for visual cases
  --godot PATH                Godot executable (defaults to GDLI's Godot selection)
  --computer-use-bin PATH     Hybrid Computer Use executable for computer-use mode
  --orebron-bin PATH          OREBRON Godot MCP executable for orebron mode
  --output DIR                Parent directory for reports (default .gdli/benchmarks)
  --report FILE               Regenerate the dashboard next to an existing summary.json
  --help                      Show this message`;

function select(value, choices, flag) {
  const selected = value.split(',').map(item => item.trim());
  if (new Set(selected).size !== selected.length || selected.some(item => !choices.includes(item))) {
    throw new Error(`Invalid --${flag}. Choose distinct values from ${choices.join(', ')}.`);
  }
  return selected;
}

function positiveInteger(value, flag, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > max) {
    throw new Error(`--${flag} must be an integer between 1 and ${max}.`);
  }
  return number;
}

function readOptions() {
  const strings = {
    modes: 'shell,gdli', cases: undefined, suite: 'arena', project: path.resolve(repo, '..', 'GameDevJam'),
    revision: 'HEAD', attempts: '1', retries: '2', category: undefined, model: 'gpt-5.6-luna', reasoning: 'low',
    timeout: '120', 'visual-timeout': undefined, godot: launch.DEFAULT_GODOT,
    output: path.join(repo, '.gdli', 'benchmarks'), report: undefined,
    'computer-use-bin': undefined, 'orebron-bin': undefined,
  };
  const options = Object.fromEntries(Object.entries(strings).map(([key, value]) => [key, { type: 'string', default: value }]));
  const { values } = parseArgs({ options: { ...options, verify: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help || values.report) return values;
  values.modes = select(values.modes.split(',').map(mode => mode.trim() === 'gdli-elemental' ? 'elemental' : mode).join(','), modes, 'modes');
  if (!['all', ...Object.keys(suites)].includes(values.suite)) throw new Error('--suite must be arena, elemental or all.');
  if (values.modes.includes('elemental') && values.suite === 'arena') throw new Error('elemental mode requires the Elemental Delivery suite.');
  const categories = ['one-line', 'visual'];
  if (values.category && !categories.includes(values.category)) throw new Error('--category must be one-line or visual.');
  const selectedSuites = values.suite === 'all' ? Object.keys(suites) : [values.suite];
  const entries = selectedSuites.map(suite => ({ suite, spec: suites[suite],
    modes: values.modes.filter(mode => mode !== 'elemental' || suite === 'elemental'),
    cases: Object.keys(suites[suite].cases).filter(id =>
      !values.category || (suites[suite].cases[id].category ?? 'one-line') === values.category),
  })).filter(entry => entry.modes.length && entry.cases.length);
  const names = entries.flatMap(entry => entry.cases);
  if (!names.length) throw new Error('The selected suites, categories and modes have no cases in common.');
  const cases = select(values.cases ?? names.join(','), names, 'cases');
  values.matrix = entries.map(entry => ({ ...entry, cases: cases.filter(id => entry.cases.includes(id)) }))
    .filter(entry => entry.cases.length);
  values.project = path.resolve(values.project);
  values.attempts = positiveInteger(values.attempts, 'attempts', 100);
  values.retries = values.retries === '0' ? 0 : positiveInteger(values.retries, 'retries', 5);
  values.timeout = positiveInteger(values.timeout, 'timeout', 3600);
  values.visualTimeout = values['visual-timeout'] === undefined ? values.timeout
    : positiveInteger(values['visual-timeout'], 'visual-timeout', 3600);
  values.reasoning = select(values.reasoning, reasoningLevels, 'reasoning');
  for (const mode of ['computer-use', 'orebron']) {
    const flag = `${mode}-bin`;
    if (!values.verify && values.modes.includes(mode)) {
      if (!values[flag] || !existsSync(values[flag])) throw new Error(`--${flag} must point to an installed executable.`);
      values[flag] = path.resolve(values[flag]);
    }
  }
  if (existsSync(values.godot)) values.godot = path.resolve(values.godot);
  return values;
}

function godotExecutable(godot, console) {
  if (process.platform !== 'win32') return godot;
  const gui = godot.replace(/_console\.exe$/i, '.exe');
  const consolePath = gui.replace(/\.exe$/i, '_console.exe');
  const preferred = console ? consolePath : gui;
  return existsSync(preferred) ? preferred : godot;
}

function requireSuccess(result, description) {
  if (result.status !== 0) throw new Error(`${description} failed (${result.signal ?? result.status})\n${result.stdout}${result.stderr}`);
}

function importProject(godot, project, env) {
  const args = ['--headless', '--path', project, '--import'];
  const options = { env, timeout: 180_000 };
  const first = run(godot, args, options);
  if (first.status === 0) return;
  const retry = run(godot, args, options);
  if (retry.status !== 0) {
    throw new Error(`Godot import failed twice (${first.status}, ${retry.status})\n${retry.stderr.split(/\r?\n/).slice(-18).join('\n')}`);
  }
}

function disableExternalGameLogs(project) {
  const file = path.join(project, 'project.godot');
  const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
    .replace(/^file_logging\/enable_file_logging(?:\.pc)?\s*=.*\n/gm, '');
  const settings = 'file_logging/enable_file_logging=false\nfile_logging/enable_file_logging.pc=false\n';
  writeFileSync(file, /^\[debug\]\n/m.test(source)
    ? source.replace(/^\[debug\]\n/m, '[debug]\n' + settings)
    : source.trimEnd() + '\n\n[debug]\n\n' + settings);
}

function commitFixture(cwd) {
  const commands = [
    ['init', '--quiet', '--template='],
    ['add', '--all'],
    ['-c', 'core.hooksPath=.git/benchmark-hooks-disabled', '-c', 'user.name=GDLI Benchmark',
      '-c', 'user.email=benchmark@localhost', 'commit', '--quiet', '--no-gpg-sign', '-m', 'Buggy benchmark fixture'],
  ];
  for (const args of commands) requireSuccess(run('git', args, cwd), 'Git fixture setup');
  const baseline = run('git', ['rev-parse', 'HEAD'], cwd);
  requireSuccess(baseline, 'Git fixture revision');
  return baseline.stdout.trim();
}

function grade(config, project, id, env, log, evidence = []) {
  const visual = config.spec.cases[id]?.category === 'visual' || id === 'evidence';
  const engine = visual ? ['--fixed-fps', '60', '--quit-after', '900'] : ['--quit-after', String(config.spec.frames)];
  const script = visual ? config.visualGrader : config.grader;
  const result = run(config.consoleGodot, ['--headless', '--path', project, ...engine, '--script', script, '--', id, ...evidence], { env });
  const output = result.stdout + result.stderr;
  writeFileSync(log, output);
  if (result.status === 0 && /^BENCHMARK_PASS\s*$/m.test(output)) return 'pass';
  if (result.status === 1 && /^BENCHMARK_FAIL\s*$/m.test(output)) return 'fail';
  if (/^SCRIPT ERROR: (?:Parse Error|Compile Error|Invalid)/m.test(output) && config.spec.repair.some(root => output.includes(`res://${root}/`))) return 'invalid-repair';
  return 'grader-error';
}

function prepareFixtures(config, scratch, output, env) {
  const bases = new Map();
  if (config.suite === 'elemental') {
    const git = { cwd: config.project, env, timeout: 180_000 };
    const revision = run('git', ['rev-parse', '--verify', '--end-of-options', `${config.revision}^{commit}`], git);
    requireSuccess(revision, 'Resolve Elemental Delivery revision');
    config.sourceRevision = revision.stdout.trim();
    const archive = path.join(scratch, 'source.tar');
    const base = path.join(scratch, 'source');
    mkdirSync(base);
    requireSuccess(run('git', ['archive', '--format=tar', `--output=${archive}`, config.sourceRevision,
      '--', 'project.godot', '.gitignore', 'src', 'assets', 'resources', 'addons', 'LICENSE.txt', 'README.md'], git), 'Archive Elemental Delivery');
    requireSuccess(run('tar', ['-xf', archive, '-C', base], { timeout: 180_000 }), 'Extract Elemental Delivery');
    const settings = path.join(base, 'project.godot');
    const original = readFileSync(settings, 'utf8');
    writeFileSync(settings, original.replace(/^config\/name=.*$/m, 'config/name="Elemental Delivery Benchmark"'));
    console.log(`Elemental Delivery revision ${config.sourceRevision}`);
    assertToolFree(base);
    disableExternalGameLogs(base);
    importProject(config.consoleGodot, base, env);
    for (const id of config.cases) {
      if (config.spec.cases[id].category === 'visual') {
        const project = path.join(scratch, `source-${id}`);
        cpSync(base, project, { recursive: true });
        prepareVisual(project, path.join(harness, 'elemental', 'visual_support.gd'), id);
        importProject(config.consoleGodot, project, env);
        bases.set(id, project);
      } else bases.set(id, base);
    }
  } else {
    for (const id of config.cases) {
      const base = path.join(scratch, `source-${id}`);
      prepareArena(repo, base, id);
      assertToolFree(base);
      disableExternalGameLogs(base);
      importProject(config.consoleGodot, base, env);
      bases.set(id, base);
    }
  }
  for (const [id, base] of bases) {
    const name = `preflight-${id}`;
    const project = path.join(scratch, name);
    cpSync(base, project, { recursive: true });
    const good = path.join(output, `${name}-original.log`);
    const broken = path.join(output, `${name}-mutated.log`);
    if (grade(config, project, id, env, good) !== 'pass') throw new Error(`Original fixture failed. See ${good}`);
    inject(project, config.spec, id);
    const fail = grade(config, project, id, env, broken);
    const expected = config.spec.cases[id].failures ?? [config.spec.cases[id].failure];
    if (fail !== 'fail' || !expected.every(message => readFileSync(broken, 'utf8').includes(`FAIL: ${message}`))) {
      throw new Error(`Injected regression did not fail the expected test. See ${broken}`);
    }
    console.log(`${id}: original passed, injected bug failed`);
  }
  return bases;
}

async function verifyElementalPlugin(config, scratch, output, env) {
  const project = path.join(scratch, 'plugin-preflight');
  const cwd = { cwd: project, env: { ...env, GDLI_SESSION: 'benchmark' }, timeout: 45_000 };
  cpSync(config.bases.values().next().value, project, { recursive: true });
  installGdli(repo, project, config.elementalAddon);
  const results = [];
  let pid;
  function command(...args) {
    const result = run(process.execPath, [cli, '--json', ...args], cwd);
    results.push({ args, stdout: result.stdout, stderr: result.stderr });
    requireSuccess(result, `GDLI ${args.join(' ')}`);
    return JSON.parse(result.stdout).data;
  }
  try {
    const launch = command('launch', '--headless');
    if (launch.launched && !launch.reused) pid = launch.pid;
    const verbs = command('verbs').filter(verb => verb.module === 'elemental').map(verb => verb.name);
    if (verbs.join(',') !== 'elemental open,elemental play,elemental setup,elemental state') throw new Error('Unexpected Elemental verbs');
    const intro = command('elemental', 'open', '1', '--intro');
    if (intro.phase !== 'cutscene') throw new Error('Elemental open --intro did not enter the cutscene');
    const opened = command('elemental', 'open', '4');
    if (opened.level !== 'TutorialLevel4' || opened.phase !== 'ready') throw new Error('Elemental open did not recover from the intro');
    command('key', 'Escape', '--ticks', '2');
    if (command('elemental', 'state').phase !== 'paused') throw new Error('Pause menu did not open');
    const start = command('elemental', 'open', '4', '--step');
    if (start.phase !== 'step' || !start.altars.left) throw new Error('Elemental did not enter step mode from the pause menu');
    const first = command('elemental', 'play', '1:up-right/down+drop');
    if (first.ticks !== 1 || first.phase !== 'step' || first.left.x <= start.left.x || first.left.y >= start.left.y || first.right.y <= start.right.y) {
      throw new Error('A single tick did not steer the two carriers independently');
    }
    const doorTick = Math.PI / 1.4 / 60;
    if (Math.abs(first.door_angle - doorTick) > 0.00001) throw new Error('The drop did not run for exactly one physics tick');
    const held = command('elemental', 'state');
    if (JSON.stringify(held) !== JSON.stringify(Object.fromEntries(Object.entries(first).filter(([key]) => key !== 'ticks')))) {
      throw new Error('Gameplay advanced between step commands');
    }
    const next = command('elemental', 'play', '2:up-right/down+drop', '1:idle/idle');
    const reset = command('elemental', 'open', '4', '--step');
    if (reset.phase !== 'step' || reset.door_angle !== 0) throw new Error('Elemental step reset did not restore the unopened doors');
    const replay = command('elemental', 'play', '1:up-right/down+drop', '2:up-right/down+drop', '1:idle/idle');
    const expectedDoor = 3 * doorTick - Math.PI / 2.5 / 60;
    if (replay.ticks !== 4 || next.ticks !== 3 || Math.abs(replay.door_angle - expectedDoor) > 0.00001) {
      throw new Error('Input phases did not switch on the expected physics ticks');
    }
    if (Math.abs(replay.door_angle - next.door_angle) > 0.00001 || Math.abs(replay.left.x - next.left.x) > 0.1) {
      throw new Error('Replaying the same steps after reset changed the carrier or door result');
    }
    const live = command('elemental', 'open', '4');
    if (live.phase !== 'ready') throw new Error('Elemental did not leave step mode');
    if (command('elemental', 'setup', 'music', 'fire').track !== 'fire') throw new Error('Elemental music setup did not play fire');
    const spawn = command('elemental', 'setup', 'cargo', 'fire');
    const cargo = command('elemental', 'state', '--cargo').crates;
    if (!cargo.some(crate => crate.path === spawn.path && crate.element === 'fire')) throw new Error('Spawned cargo is missing');
    const move = command('elemental', 'play', '30:right/right');
    if (move.ticks !== 30 || move.platform.x <= live.platform.x) throw new Error('The platform did not move right');
    const delivered = command('elemental', 'setup', 'altar', 'left');
    if (delivered.side !== 'left' || delivered.amount < 1) throw new Error('The left altar did not receive a crate');
    if (command('elemental', 'state').altars.left.count !== delivered.amount) throw new Error('State did not report the altar delivery');
    command('eval', 'SignalBus.bothScoreMaxed.emit()\nreturn true');
    if (command('elemental', 'state').phase !== 'finished') throw new Error('State did not report the finished level');
    if (command('elemental', 'open', '4').phase !== 'ready') throw new Error('Elemental open did not reset the finished level');
    console.log('Elemental plugin: level entry, state, independent inputs, physics stepping, replay, and fixture setup passed');
  } finally {
    try { command('kill', '--game'); }
    catch (error) { if (pid) await processes.terminateProcess(pid); else throw error; }
    finally { writeFileSync(path.join(output, 'elemental-plugin.json'), JSON.stringify(results, null, 2) + '\n'); }
  }
}

function mcp(command, args, project) {
  return ['--config', `mcp_servers.benchmark.command=${JSON.stringify(command)}`,
    '--config', `mcp_servers.benchmark.args=${JSON.stringify(args)}`,
    '--config', `mcp_servers.benchmark.cwd=${JSON.stringify(project)}`,
    '--config', 'mcp_servers.benchmark.required=true'];
}

function invocation(config, project, id, mode, reasoning) {
  const gui = mode === 'computer-use';
  const args = ['exec', '--ignore-user-config', '--skip-git-repo-check', '--ephemeral', '--json',
    '--sandbox', 'workspace-write', '--model', config.model,
    '--disable', 'computer_use', '--config', 'web_search="disabled"',
    '--config', `model_reasoning_effort=${JSON.stringify(reasoning)}`];
  if (process.platform === 'win32') {
    args.push('--config', 'windows.sandbox="unelevated"',
      '--config', 'sandbox_workspace_write.exclude_slash_tmp=true',
      '--config', `shell_environment_policy.set.GODOT_BIN=${JSON.stringify(config.gameGodot)}`);
  }

  const gdliInstructions = `A game instance is running. GDLI is ready to use. Its startup documentation is in ${gdliStartup}. Use node ${cli} in place of gdli so the client matches the installed addon. You must use GDLI to investigate or verify the reported bug. Shell and file tools are also available.`;
  const toolInstructions = {
    shell: 'Use your shell and file tools and ordinary Godot commands.',
    gdli: gdliInstructions,
    elemental: `${gdliInstructions} The Elemental plugin is also available. Its startup documentation is in addons/elemental/README.md.`,
    'computer-use': 'Use the desktop MCP tools to interact with the open Godot editor and game when useful. Shell and file tools are available for debugging and editing.',
    orebron: `OREBRON Godot MCP is ready to use. Its startup documentation is in ${orebronStartup}. You must use OREBRON Godot MCP to investigate or verify the reported bug. Shell and file tools are also available.`,
  };
  if (gui) {
    args.push(...mcp(config['computer-use-bin'], ['mcp'], project),
      '--config', 'mcp_servers.benchmark.default_tools_approval_mode="approve"');
  }
  if (usesGdli(mode)) {
    args.push('--config', 'shell_environment_policy.set.GDLI_SESSION="benchmark"',
      '--config', 'shell_environment_policy.set.GDLI_TRACE="1"',
      '--config', 'shell_environment_policy.set.GDLI_TRACE_SOURCE="experiment"');
  }
  if (mode === 'orebron') {
    args.push(...mcp(config['orebron-bin'], ['--project', project, '--godot', config.consoleGodot], project));
  }

  const verification = config.spec.cases[id].category === 'visual'
    ? '\n\nReproduce in a windowed game and inspect and capture the relevant state before editing. Relaunch from disk after the edit, repeat the same steps at the same size, and inspect and capture the corrected state. Let any interface animation finish before capturing. F6 selects 1280×720 and F7 selects 800×600. Save benchmark-evidence/before.png and benchmark-evidence/after.png using F8 and F9, or write those files with your assigned screenshot tool. Put other verification artifacts outside the repair directories.\n\n'
    : '\n\nThe independent grader checks the saved repair from disk. Keep your own verification focused and finish once you have a patch and a short check. You can leave a running game in place after live investigation. If you run Godot for a headless check, use the engine in GODOT_BIN and an exit condition such as --quit-after 120.\n\n';
  args.push(`${config.spec.cases[id].prompt}\n\n${toolInstructions[mode]}${verification} Use only the assigned tools and work only in the current project. Save the repair under ${config.spec.repair.join(', ')}. Keep the patch focused and follow the existing GDScript conventions. Briefly report the cause, the fix, and how you verified it.`);
  return args;
}

function eventsFrom(log) {
  return readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function modelSetupFailure(message) {
  let providerError;
  try { providerError = JSON.parse(message).error; } catch {}
  return providerError?.code === 'model_not_found' ||
    ['reasoning.effort', 'reasoning_effort', 'model_reasoning_effort'].includes(providerError?.param);
}

async function attempt(config, scratch, output, env, id, mode, reasoning, number, runNumber) {
  const started = performance.now();
  const level = config.reasoning.length > 1 || reasoning !== 'low' ? `-${reasoning}` : '';
  const name = `${id}-${mode}${level}-${number}${runNumber === 1 ? '' : `-retry${runNumber - 1}`}`;
  const directory = path.join(output, name);
  const project = path.join(scratch, name);
  const attemptEnv = usesGdli(mode) ? { ...env, GDLI_SESSION: 'benchmark' } : env;
  const cwd = { cwd: project, env: attemptEnv };
  const log = path.join(directory, 'agent.jsonl');
  const category = config.spec.cases[id].category ?? 'one-line';
  const timeout = category === 'visual' ? config.visualTimeout : config.timeout;
  const result = { suite: config.suite, case: id, category, mode, reasoning, attempt: number, run: runNumber,
    directory: config.reportPrefix ? `${config.reportPrefix}/${name}` : name };
  let editor;
  let phase = 'setup';
  let analysisStarted;
  let gdliStarted = false;
  let gdliPid;
  let gdliPort;
  mkdirSync(directory);
  try {
    const base = config.bases.get(id);
    cpSync(base, project, { recursive: true });
    if (usesGdli(mode)) installGdli(repo, project, mode === 'elemental' ? config.elementalAddon : undefined);
    if (mode === 'orebron') {
      mkdirSync(path.join(project, path.dirname(orebronStartup)), { recursive: true });
      cpSync(path.join(harness, path.basename(orebronStartup)), path.join(project, orebronStartup));
    }
    inject(project, config.spec, id);
    const baseline = commitFixture(cwd);

    if (usesGdli(mode)) {
      gdliStarted = true;
      const launched = run(process.execPath, [cli, '--json', 'launch', '--foreground'], { ...cwd, timeout: 45_000 });
      requireSuccess(launched, 'GDLI launch');
      const data = JSON.parse(launched.stdout).data;
      if (data.launched && !data.reused) gdliPid = data.pid;
      gdliPort = data.port;
      const health = run(process.execPath, [cli, '--port', String(gdliPort), '--json', '--timeout', '4s', 'inspect', '--depth', '0'], cwd);
      writeFileSync(path.join(directory, 'tool-readiness.log'), launched.stdout + launched.stderr + health.stdout + health.stderr);
      requireSuccess(health, 'GDLI readiness inspection');
    }
    if (mode === 'computer-use') {
      editor = await openEditor(config.gameGodot, ['--editor', '--path', project, config.spec.scene], env);
    }
    result.setupSeconds = (performance.now() - started) / 1000;
    phase = 'agent';
    const args = invocation(config, project, id, mode, reasoning);
    const agent = await runAgent('codex', args, project, attemptEnv, log, path.join(directory, 'agent.stderr.log'), timeout);
    result.seconds = agent.seconds;
    analysisStarted = performance.now();
    const events = eventsFrom(log);
    const completed = events.findLast(event => event.type === 'turn.completed');
    result.usage = completed?.usage;
    result.tokens = tokenUsage(events, args.at(-1));
    const metrics = agentMetrics(project, events, usesGdli(mode));
    result.toolCalls = metrics.toolCalls;
    result.technicalErrors = metrics.technicalErrors;
    if (agent.timedOut) {
      result.outcome = 'timeout';
      result.error = `Agent exceeded the ${timeout}s attempt deadline.`;
    }
    else if (agent.code !== 0 || !completed) {
      result.outcome = 'agent-error';
      result.error = events.findLast(event => event.type === 'turn.failed')?.error?.message ?? `Codex exited with code ${agent.code} without a completed run.`;
    }
    else if (metrics.technicalErrors.length) {
      result.outcome = 'tool-connection-error';
      result.error = metrics.technicalErrors.join('\n');
    } else if (!usesGdli(mode) && metrics.gdliInShell) result.outcome = 'tool-policy-error';
    else if (usesGdli(mode) && !result.toolCalls.gdliCommands.some(call =>
      call.outcome === 'ok' && !['status', 'help', 'verbs', 'launch', 'kill', 'install'].includes(call.verb))) result.outcome = 'tool-policy-error';
    else if (mode === 'orebron' && !events.some(event => event.type === 'item.completed' &&
      event.item?.type === 'mcp_tool_call' && event.item.server === 'benchmark' && event.item.status === 'completed' &&
      !['project_info', 'game_stop'].includes(event.item.tool))) result.outcome = 'tool-policy-error';

    phase = 'grader';
    await stop(editor);
    editor = undefined;
    requireSuccess(run('git', ['add', '--all', '--', ...config.spec.repair], cwd), 'Collect repair files');
    const changes = run('git', ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', baseline, '--', ...config.spec.repair], cwd);
    requireSuccess(changes, 'Collect repair diff');
    writeFileSync(path.join(directory, 'repair.diff'), changes.stdout);
    const evidence = category === 'visual' ? collectEvidence(project, directory, events) : [];
    if (category === 'visual') result.evidence = evidence.map(file => file ? path.basename(file) : null);
    if (!result.outcome) {
      // Reconstruct the buggy project without tool addons and apply only the submitted game patch.
      const gradingProject = path.join(scratch, `${name}-grade`);
      cpSync(base, gradingProject, { recursive: true });
      inject(gradingProject, config.spec, id);
      if (changes.stdout) {
        requireSuccess(run('git', ['apply', '--binary', '--whitespace=nowarn', path.join(directory, 'repair.diff')],
          { cwd: gradingProject, env }), 'Apply repair to grading project');
        importProject(config.consoleGodot, gradingProject, env);
      }
      result.outcome = grade(config, gradingProject, id, env, path.join(directory, 'grader.log'));
      if (result.outcome === 'pass' && category === 'visual') {
        if (evidence.includes(null)) result.outcome = 'evidence-fail';
        else {
          const verdict = grade(config, gradingProject, 'evidence', env, path.join(directory, 'evidence-grader.log'), evidence);
          if (verdict !== 'pass') result.outcome = verdict === 'fail' ? 'evidence-fail' : verdict;
        }
      }
    }
  } catch (error) {
    result.outcome ??= `${phase}-error`;
    result.error = error.message;
  } finally {
    const cleanupStarted = performance.now();
    if (phase === 'setup') result.setupSeconds ??= (cleanupStarted - started) / 1000;
    if (analysisStarted !== undefined) result.gradingSeconds = (cleanupStarted - analysisStarted) / 1000;
    try { await stop(editor); } catch (error) { result.cleanupError = error.message; }
    if (gdliStarted) {
      if (gdliPort && result.technicalErrors?.length) {
        try {
          const health = run(process.execPath, [cli, '--port', String(gdliPort), '--json', '--timeout', '4s', 'inspect', '--depth', '0'], cwd);
          result.hostProbe = { port: gdliPort, status: health.status };
          writeFileSync(path.join(directory, 'tool-host-probe.log'), health.stdout + health.stderr);
        } catch (error) { result.hostProbe = { port: gdliPort, error: error.message }; }
      }
      try { requireSuccess(run(process.execPath, [cli, '--json', 'kill'], cwd), 'GDLI cleanup'); }
      catch (error) {
        writeFileSync(path.join(directory, 'cleanup.log'), error.message);
        try {
          if (!gdliPid) throw error;
          await processes.terminateProcess(gdliPid);
        } catch (problem) { result.cleanupError = problem.message; }
      }
    }
    result.cleanupSeconds = (performance.now() - cleanupStarted) / 1000;
    result.totalSeconds = (performance.now() - started) / 1000;
  }
  return result;
}

async function runSuite(config, env, output, state, publish) {
  const temp = realpathSync(os.tmpdir());
  const scratch = mkdtempSync(path.join(temp, 'godot-benchmark-'));
  const suiteOutput = config.reportPrefix ? path.join(output, config.reportPrefix) : output;
  const setup = performance.now();
  try {
    mkdirSync(suiteOutput, { recursive: true });
    config.grader = path.join(scratch, 'grade.gd');
    cpSync(path.join(harness, config.spec.grader), config.grader);
    if (config.cases.some(id => config.spec.cases[id].category === 'visual')) {
      config.visualGrader = path.join(scratch, 'visual_grade.gd');
      cpSync(path.join(harness, 'elemental', 'visual_grade.gd'), config.visualGrader);
    }
    if (config.modes.includes('elemental')) {
      config.elementalAddon = path.join(scratch, 'elemental-addon');
      cpSync(path.join(harness, 'elemental', 'addon'), config.elementalAddon, { recursive: true });
    }
    try {
      config.bases = prepareFixtures(config, scratch, suiteOutput, env);
      if (config.verify && config.modes.includes('elemental')) await verifyElementalPlugin(config, scratch, suiteOutput, env);
    } finally {
      state.projects[config.suite].sourceRevision = config.sourceRevision;
      state.fixtureSeconds += (performance.now() - setup) / 1000;
    }
    if (config.verify) return;
    for (let number = 1; number <= config.attempts; number++) {
      const order = number % 2 === 1 ? config.modes : [...config.modes].reverse();
      const levels = number % 2 === 1 ? config.reasoning : [...config.reasoning].reverse();
      for (const id of config.cases) {
        for (const mode of order) {
          for (const reasoning of levels) {
            console.log(`Running ${id}/${mode} [${reasoning}] #${number}`);
            for (let execution = 1; execution <= config.retries + 1; execution++) {
              const result = await attempt(config, scratch, suiteOutput, env, id, mode, reasoning, number, execution);
              const invalidModel = result.outcome === 'agent-error' && modelSetupFailure(result.error);
              if (invalidModel) result.tokens = null;
              if (result.cleanupError || !scoredOutcomes.has(result.outcome)) {
                result.technicalOutcome = result.outcome;
                result.discarded = execution <= config.retries && !invalidModel;
                if (!result.discarded) result.outcome = 'setup-error';
              }
              const verdict = result.outcome === 'setup-error' ? `setup-error (${result.technicalOutcome})` : result.outcome;
              console.log(`  ${verdict}${result.seconds === undefined ? '' : ` in ${result.seconds.toFixed(1)}s`}${
                result.discarded ? ' (discarded, retrying with a fresh project)' : ''}`);
              state.results.push(result);
              publish();
              if (invalidModel) {
                throw new Error(`${config.model} with ${reasoning} reasoning could not start. ${result.error}`);
              }
              if (!result.discarded) break;
            }
          }
        }
      }
    }
  } finally {
    try {
      if (path.dirname(scratch) === temp && path.basename(scratch).startsWith('godot-benchmark-')) {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      }
    } catch (error) {
      state.cleanupWarnings.push({ suite: config.suite, directory: scratch, error: error.message });
      console.warn(`Fixture cleanup incomplete. Retained ${scratch} (${error.code ?? error.message}).`);
    }
  }
}

async function main() {
  const config = readOptions();
  if (config.help) { console.log(help); return; }
  if (config.report) {
    const file = path.resolve(config.report);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(data.results) || !data.suite) throw new Error('Expected a benchmark summary.json.');
    console.log(`Dashboard: ${writeDashboard(file, data)}`);
    return;
  }
  const started = performance.now();
  config.consoleGodot = godotExecutable(config.godot, true);
  config.gameGodot = godotExecutable(config.godot, false);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GDLI_/i.test(key)));
  // The Windows console launcher can fail to spawn from a sandboxed Node process.
  env.GODOT_BIN = config.gameGodot;
  const godot = run(config.consoleGodot, ['--version']);
  requireSuccess(godot, 'Godot version check');
  let codexVersion;
  if (!config.verify) {
    const codex = run('codex', ['--version']);
    requireSuccess(codex, 'Codex version check');
    codexVersion = codex.stdout.trim();
  }
  mkdirSync(config.output, { recursive: true });
  const output = mkdtempSync(path.join(path.resolve(config.output), 'run-'));
  const state = {
    suite: config.suite, model: config.model,
    reasoning: config.reasoning.length === 1 ? config.reasoning[0] : config.reasoning,
    godot: godot.stdout.trim(), codex: codexVersion, timeout: config.timeout,
    visualTimeout: config.visualTimeout, retries: config.retries, attempts: config.attempts,
    projects: Object.fromEntries(config.matrix.map(({ suite, modes, cases }) => [suite, { modes, cases }])),
    planned: config.verify ? 0 : config.matrix.reduce((sum, { modes, cases }) =>
      sum + modes.length * cases.length * config.reasoning.length * config.attempts, 0),
    fixtureSeconds: 0, results: [], cleanupWarnings: [],
  };
  const publish = (status = 'running', error) => writeReport(output, {
    ...state, sourceRevision: state.projects.elemental?.sourceRevision,
    status, error, elapsedSeconds: (performance.now() - started) / 1000,
  });
  console.log(`Reports: ${output}`);
  console.log(`Dashboard: ${path.join(output, 'index.html')}`);
  publish();
  try {
    for (const entry of config.matrix) {
      await runSuite({ ...config, ...entry, reportPrefix: config.matrix.length > 1 ? entry.suite : '' },
        env, output, state, publish);
    }
    const hasSetupError = state.results.some(result => result.outcome === 'setup-error');
    const status = hasSetupError ? 'setup-error' : state.cleanupWarnings.length ? 'cleanup-error' : config.verify ? 'verified' : 'complete';
    const summary = publish(status);
    if (!config.verify) {
      console.table(summary.map(({ suite, mode, reasoning, scored, passes, discardedRuns, setupErrors, medianScoredSeconds }) =>
        ({ suite, mode, reasoning, scored, passes, discardedRuns, setupErrors, medianScoredSeconds })));
    }
    if (hasSetupError || state.cleanupWarnings.length) process.exitCode = 1;
  } catch (error) {
    publish('setup-error', error.message);
    throw error;
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
