const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual, promisify } = require('node:util');
const { DEFAULT_GODOT } = require('../src/launch');
const git = require('./git');

const addonPath = 'addons/godot_agent_cli';
const cliPath = 'cli/bin/gdli.js';
const installedAddon = path.resolve(__dirname, '../..');
const generated = new Set(['.git', '.godot', '.gdli', 'node_modules', 'dist']);
const owns = (value, key) => Object.hasOwn(value, key);
const inTree = (...segments) => segments.filter(Boolean).join('/');
const exec = promisify(execFile);

function inputError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw inputError(`${label} must be an object.`);
  return value;
}

function text(value, label, max = 8192) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) {
    throw inputError(`${label} must contain between 1 and ${max} characters.`);
  }
  return value;
}

function integer(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw inputError(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function relative(value, label, allowRoot = false) {
  const file = text(value, label, 1024).replaceAll('\\', '/');
  if (allowRoot && file === '.') return file;
  if (file.split('/').some(part => !part || part === '.' || part === '..' || part.includes(':') || generated.has(part.toLowerCase()))) {
    throw inputError(`${label} must be a relative path inside the project.`);
  }
  return file;
}

function slug(value, label) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value)) {
    throw inputError(`${label} must use lowercase letters, digits, or hyphens and start with a letter or digit.`);
  }
  return value;
}

function normalizeCase(input) {
  const item = object(input, 'Case');
  const id = slug(item.id, 'Case ID');
  const title = text(item.title, 'Case title', 180);
  const projectRef = text(item.projectRef ?? 'HEAD', 'Starting revision', 240);
  const fixedRef = item.fixedRef == null || item.fixedRef === '' ? undefined : text(item.fixedRef, 'Known fixed revision', 240);
  const prompt = item.prompt == null || item.prompt === '' ? undefined : text(item.prompt, 'Initial prompt');
  const prompts = Object.fromEntries(Object.entries(object(item.prompts ?? {}, 'Prompt variants')).map(([key, value]) => {
    slug(key, 'Prompt variant');
    if (typeof value === 'string') return [key, text(value, `Prompt ${key}`)];
    const source = object(value, `Prompt ${key}`);
    return [key, { ref: text(source.ref, 'Prompt revision', 240), path: relative(source.path, 'Prompt file') }];
  }));
  const raw = object(item.grader, 'Grader');
  const args = raw.args ?? [];
  if (!Array.isArray(args) || args.length > 48 || args.some(arg => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'))) {
    throw inputError('Grader arguments must be a list of strings.');
  }
  const exitCode = integer(raw.exitCode ?? 0, 'Expected exit code', 0, 255);
  let grader;
  if (raw.kind === 'node') {
    grader = { kind: 'node', ref: text(raw.ref ?? 'HEAD', 'Grader revision', 240), path: relative(raw.path, 'Grader script'), args, exitCode };
    if (!/\.(?:js|cjs|mjs)$/i.test(grader.path)) throw inputError('Choose a .js, .cjs, or .mjs grader script.');
  } else if (raw.kind === 'gdli') {
    if (!args.length || args.some(arg => /^--(?:port|project|godot)(?:=|$)/i.test(arg))) {
      throw inputError('Enter a GDLI command for the fixture without a port, project, or engine override.');
    }
    if (!Array.isArray(raw.assertions ?? [])) throw inputError('Grader assertions must be a list.');
    const assertions = (raw.assertions ?? []).map(assertion => {
      object(assertion, 'Grader assertion');
      const field = text(assertion.path, 'Assertion field', 240);
      if (!field.split('.').every(segment => /^[\w-]+$/.test(segment)) || !owns(assertion, 'equals') || assertion.equals === undefined) {
        throw inputError('Each assertion needs a dotted JSON field and an expected value.');
      }
      return { path: field, equals: assertion.equals };
    });
    grader = { kind: 'gdli', args, assertions, exitCode };
  } else throw inputError('Choose a GDLI command or a versioned Node grader.');
  if (!Array.isArray(item.repairPaths ?? ['.'])) throw inputError('Repair paths must be a list.');
  const repairPaths = [...new Set((item.repairPaths ?? ['.']).map(file => relative(file, 'Repair path', true)))];
  const evidence = item.evidence == null || item.evidence === '' ? undefined : text(item.evidence, 'Evidence');
  return { id, title, projectRef, ...(fixedRef && { fixedRef }), ...(prompt && { prompt }), prompts, grader, repairPaths, ...(evidence && { evidence }) };
}

function toolLocation(directory, projectPath, sha) {
  for (const relative of new Set([inTree(projectPath, addonPath), addonPath])) {
    if (git.hasFile(directory, sha, `${relative}/${cliPath}`) && git.hasFile(directory, sha, `${relative}/core/server.gd`)) return relative;
  }
}

function addonEntries(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).filter(entry => !generated.has(entry.name.toLowerCase()))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

function addonDigest(directory) {
  const hash = createHash('sha256');
  function add(relative) {
    for (const entry of addonEntries(path.join(directory, relative))) {
      const name = inTree(relative, entry.name);
      if (entry.isDirectory()) add(name);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(path.join(directory, name));
        hash.update(JSON.stringify([name, bytes.length]) + '\n').update(bytes);
      } else throw new Error(`The installed GDLI build contains an unsupported file at ${name}.`);
    }
  }
  add('');
  return hash.digest('hex');
}

function prepareRun(root, definition, request) {
  const item = normalizeCase(definition);
  const settings = object(request, 'Run');
  const mode = settings.mode;
  if (!['verify', 'compare', 'agent'].includes(mode)) throw inputError('Choose Verify a case, Compare commits, or Compare agent runs.');
  const { directory, projectPath } = git.repository(root);
  function pin(ref, label) {
    try { return git.resolve(directory, text(ref, label, 240), label); }
    catch (error) { throw inputError(error.message); }
  }
  if (mode === 'verify' && !item.fixedRef) throw inputError('Set a known fixed revision before verifying this case.');
  const pinnedGrader = item.grader.kind === 'node' ? { ...item.grader, ref: pin(item.grader.ref, 'grader revision') } : item.grader;
  if (pinnedGrader.kind === 'node' && !git.hasFile(directory, pinnedGrader.ref, inTree(projectPath, pinnedGrader.path))) {
    throw inputError(`The selected grader script does not exist at ${pinnedGrader.ref}.`);
  }
  function resolveSide(side, selection = {}) {
    object(selection, `${side} settings`);
    if (mode === 'compare' && side === 'candidate' && !selection.projectRef && !item.fixedRef) {
      throw inputError('Choose a candidate project revision.');
    }
    const fallback = side === 'candidate' && mode !== 'agent' ? item.fixedRef : undefined;
    const projectRef = pin((mode === 'verify' ? null : selection.projectRef) || fallback || item.projectRef, `${side} project revision`);
    if (!git.hasFile(directory, projectRef, inTree(projectPath, 'project.godot'))) {
      throw inputError(`The ${side} revision has no project.godot at the current project path.`);
    }
    let toolRef = 'installed';
    let toolPath;
    if (mode === 'agent' || pinnedGrader.kind === 'gdli') {
      const ref = selection.toolRef;
      if (ref && ref !== 'installed') {
        toolRef = pin(ref, `${side} GDLI revision`);
        toolPath = toolLocation(directory, projectPath, toolRef);
        if (!toolPath) throw inputError(`The ${side} GDLI revision does not contain a matching CLI and add-on.`);
      } else if (!ref && mode === 'compare') {
        toolPath = toolLocation(directory, projectPath, projectRef);
        if (toolPath) toolRef = projectRef;
      }
    }
    const promptName = selection.prompt && selection.prompt !== 'default' ? slug(selection.prompt, `${side} prompt`) : undefined;
    let prompt = item.prompt;
    let promptRef;
    let promptPath;
    if (promptName) {
      const selected = item.prompts[promptName];
      if (!selected) throw inputError(`Unknown prompt variant ${promptName}.`);
      if (typeof selected === 'string') prompt = selected;
      else {
        promptRef = pin(selected.ref, `${side} prompt revision`);
        promptPath = selected.path;
        try { prompt = text(git.blob(directory, promptRef, inTree(projectPath, promptPath), 'prompt', 33 * 1024).toString('utf8'), `${side} prompt`); }
        catch (error) { throw inputError(error.message); }
      }
    }
    if (mode === 'agent' && !prompt) throw inputError(`Set an initial prompt for the ${side} agent.`);
    return { projectRef, toolRef, ...(toolPath && { toolPath }), ...(prompt && { prompt }), ...(promptName && { promptName }), ...(promptRef && { promptRef, promptPath }) };
  }
  const baseline = resolveSide('baseline', settings.baseline);
  const candidate = resolveSide('candidate', settings.candidate);
  if (mode === 'verify' && baseline.projectRef === candidate.projectRef) throw inputError('Verify needs different broken and fixed revisions.');
  if (mode === 'agent' && baseline.projectRef !== candidate.projectRef) throw inputError('Agent comparisons need the same starting project revision on both sides.');
  if (mode === 'agent' && !item.repairPaths.length) throw inputError('Enter at least one permitted repair path for an agent run.');
  const needsInstalled = pinnedGrader.kind === 'gdli' && (mode === 'agent' || baseline.toolRef === 'installed' || candidate.toolRef === 'installed') ||
    mode === 'agent' && (baseline.toolRef === 'installed' || candidate.toolRef === 'installed');
  const model = settings.model ? text(settings.model, 'Model', 180) : undefined;
  const reasoning = settings.reasoning ? text(settings.reasoning, 'Reasoning', 32) : 'low';
  if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(reasoning)) throw inputError('Choose a supported reasoning level.');
  const godot = text(settings.godot || DEFAULT_GODOT, 'Godot executable', 1024);
  return { mode, case: item, grader: pinnedGrader, baseline, candidate, ...(needsInstalled && { installedDigest: addonDigest(installedAddon) }),
    ...(model && { model }), reasoning, attempts: mode === 'verify' ? 1 : integer(settings.attempts ?? 1, 'Attempts per side', 1, 20),
    timeout: integer(settings.timeout ?? 120, 'Deadline in seconds per step', 1, 1800), godot };
}

function checkedPath(root, ...parts) {
  const target = path.resolve(root, ...parts);
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('A fixture path escaped its workspace.');
  let prefix = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    prefix = path.join(prefix, part);
    let info;
    try { info = fs.lstatSync(prefix); } catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (info.isSymbolicLink()) throw new Error(`A fixture path uses a symbolic link: ${relative}.`);
  }
  return target;
}

function copyAddon(source, target) {
  fs.cpSync(source, target, { recursive: true, filter: file => !generated.has(path.basename(file).toLowerCase()) });
}

function configureGame(project) {
  const filename = checkedPath(project, 'override.cfg');
  let source = fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8').replaceAll('\r\n', '\n') : '';
  function set(section, key, value) {
    const header = `[${section}]`;
    const lines = source.split('\n');
    const start = lines.findIndex(line => line.trim() === header);
    if (start < 0) { source = `${source.trimEnd()}\n\n${header}\n${key}=${value}\n`; return; }
    const next = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
    const index = lines.findIndex((line, index) => index > start && (next === -1 || index < next) && line.trimStart().split('=')[0].trimEnd() === key);
    if (index < 0) lines.splice(start + 1, 0, `${key}=${value}`);
    else lines[index] = `${key}=${value}`;
    source = lines.join('\n');
  }
  set('autoload', 'GodotAgentCli', '"*res://addons/godot_agent_cli/core/server.gd"');
  set('debug', 'file_logging/enable_file_logging', 'false');
  set('debug', 'file_logging/enable_file_logging.pc', 'false');
  fs.writeFileSync(filename, source);
}

function fixtureEnv(project, godot) {
  const env = Object.fromEntries(Object.entries(git.environment()).filter(([key]) => !/^GDLI_/i.test(key)));
  const projectEnv = { GDLI_SESSION: `benchmark-${randomUUID().slice(0, 8)}`, GDLI_TRACE: '1', GDLI_TRACE_SOURCE: 'experiment', GODOT_BIN: godot };
  const userData = checkedPath(project, '.gdli', 'benchmark-user');
  fs.mkdirSync(userData, { recursive: true });
  const gameEnv = process.platform === 'win32' ? { APPDATA: userData, LOCALAPPDATA: userData } : { XDG_DATA_HOME: userData, XDG_CONFIG_HOME: userData, XDG_CACHE_HOME: userData };
  return { agent: { ...env, ...projectEnv }, game: { ...env, ...projectEnv, ...gameEnv }, overrides: { ...projectEnv, ...gameEnv } };
}

function engineExecutable(godot, console) {
  if (process.platform !== 'win32') return godot;
  const gui = godot.replace(/_console\.exe$/i, '.exe');
  const preferred = console ? gui.replace(/\.exe$/i, '_console.exe') : gui;
  return fs.existsSync(preferred) ? preferred : godot;
}

function elapsed(start) { return (performance.now() - start) / 1000; }

function recordOutput(artifacts, outputDir, directory, key, extension) {
  const file = path.join(directory, `${key}.${extension}`);
  artifacts[key] = path.relative(outputDir, file).split(path.sep).join('/');
  return file;
}

function stopIfRequested(signal) { signal?.throwIfAborted(); }

async function checkFixture(ctx, stage, project, env) {
  const { grader } = ctx.plan;
  const args = grader.kind === 'node' ? [stage.graderScript || ctx.graderScript, ...grader.args] : [stage.cli, '--json', ...grader.args];
  const stdout = recordOutput(stage.result.artifacts, ctx.outputDir, stage.artifacts, 'grader', 'log');
  const stderr = recordOutput(stage.result.artifacts, ctx.outputDir, stage.artifacts, 'graderErrors', 'log');
  const receipt = await ctx.runAgent(process.execPath, args, project, env, stdout, stderr, ctx.plan.timeout, ctx.signal ? { signal: ctx.signal } : {});
  stopIfRequested(ctx.signal);
  stage.result.graderExitCode = receipt.code;
  if (receipt.timedOut) return 'timeout';
  if (receipt.code === null) { stage.result.error = 'The grader exited without a result.'; return 'grader-error'; }
  const errors = fs.readFileSync(stderr, 'utf8');
  if (grader.kind === 'node' && (receipt.code !== grader.exitCode && receipt.code !== 1 || /(?:MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION|^SyntaxError:)/m.test(errors))) {
    stage.result.error = 'The Node grader did not report a check result. See its error log.';
    return 'grader-error';
  }
  if (grader.kind === 'gdli' && (grader.assertions.length || receipt.code !== grader.exitCode)) {
    let output;
    try { output = JSON.parse(fs.readFileSync(stdout, 'utf8')); }
    catch { stage.result.error = 'The GDLI grader did not produce a JSON response.'; return 'grader-error'; }
    if (receipt.code !== grader.exitCode && output.error && /(?:connect|timeout|launch|missing)/i.test(output.error.code || '')) {
      stage.result.error = output.error.message;
      return 'grader-error';
    }
    stage.result.assertions = grader.assertions.map(({ path: field, equals }) => {
      const actual = field.split('.').reduce((value, key) => value && typeof value === 'object' && owns(value, key) ? value[key] : undefined, output);
      return { path: field, equals, ...(actual !== undefined && { actual }), passed: isDeepStrictEqual(actual, equals) };
    });
    if (stage.result.assertions.some(check => !check.passed)) return 'fail';
  }
  return receipt.code === grader.exitCode ? 'pass' : 'fail';
}

async function stageTool(ctx, project, selected, scratch) {
  let source = ctx.installedSnapshot;
  if (selected.toolRef !== 'installed') {
    const tree = path.join(scratch, 'tool-build');
    await git.materialize(ctx.repo.directory, selected.toolRef, tree, ctx.signal);
    source = checkedPath(tree, selected.toolPath);
  }
  const addon = checkedPath(project, addonPath);
  await fs.promises.rm(addon, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  fs.mkdirSync(path.dirname(addon), { recursive: true });
  copyAddon(source, addon);
  configureGame(project);
  return path.join(addon, cliPath);
}

async function hostCommand(ctx, args, project, env, signal) {
  return exec(process.execPath, args, { cwd: project, env: { ...env, GDLI_TRACE: '0' }, signal, windowsHide: true,
    timeout: ctx.plan.timeout * 1000, maxBuffer: 8 * 1024 * 1024 });
}

async function compareProbe(ctx, stage) {
  const { project, cli, env } = stage;
  try { stage.result.outcome = await checkFixture(ctx, stage, project, env.game); }
  finally { if (cli) await hostCommand(ctx, [cli, '--json', 'kill'], project, env.game).catch(() => {}); }
}

async function commitStartingCopy(directory, signal) {
  const run = args => git.run(directory, args, signal);
  await run(['init', '--quiet', '--template=']);
  const exclude = path.join(directory, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, '\n.godot/\n.gdli/\n');
  await run(['add', '--all']);
  await run(['-c', 'core.hooksPath=.git/benchmark-hooks-disabled', '-c', 'user.name=GDLI Benchmark',
    '-c', 'user.email=benchmark@localhost', 'commit', '--quiet', '--no-gpg-sign', '-m', 'Benchmark starting project']);
  return (await run(['rev-parse', 'HEAD'])).toString('utf8').trim();
}

function modelArgs(plan, selected, overrides) {
  const args = ['exec', '--ignore-user-config', '--skip-git-repo-check', '--ephemeral', '--json', '--sandbox', 'workspace-write',
    '--disable', 'computer_use', '--config', 'web_search="disabled"', '--config', `model_reasoning_effort=${JSON.stringify(plan.reasoning)}`];
  if (plan.model) args.push('--model', plan.model);
  if (process.platform === 'win32') args.push('--config', 'windows.sandbox="unelevated"', '--config', 'sandbox_workspace_write.exclude_slash_tmp=true');
  for (const [key, value] of Object.entries(overrides)) args.push('--config', `shell_environment_policy.set.${key}=${JSON.stringify(value)}`);
  const details = `\n\nWork only in this project. GDLI is available through node ${addonPath}/${cliPath}. ` +
    `Save the repair under ${plan.case.repairPaths.join(', ')}. The runner grades the saved repair independently. Briefly report the cause, repair, and verification.`;
  return [...args, '--', selected.prompt + details];
}

async function capturedRepair(ctx, stage, baseline) {
  const run = (args, env) => git.run(stage.workTree, args, ctx.signal, env ? { env } : {});
  const nulPaths = data => data.toString('utf8').split('\0').filter(Boolean);
  const changed = nulPaths(await run(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', baseline]));
  const added = nulPaths(await run(['ls-files', '--others', '--exclude-standard', '-z']));
  const exclude = ['.git', '.gdli', '.godot', addonPath, 'addons/gdli_evolution', 'override.cfg'];
  if (ctx.plan.grader.kind === 'node') exclude.push(ctx.plan.grader.path);
  for (const definition of Object.values(ctx.plan.case.prompts)) if (typeof definition !== 'string') exclude.push(definition.path);
  // Keep prompt and grader inputs fixed and discard runner settings from the patch.
  const within = (file, scope) => file === scope || file.startsWith(scope + '/');
  const prefix = ctx.repo.projectPath ? ctx.repo.projectPath + '/' : '';
  const files = [...new Set([...changed, ...added])].filter(file => {
    if (!file.startsWith(prefix)) return false;
    const relative = file.slice(prefix.length);
    return !relative.split('/').some(component => generated.has(component.toLowerCase())) &&
      !exclude.some(scope => within(relative, scope)) && ctx.plan.case.repairPaths.some(scope => scope === '.' || within(relative, scope));
  });
  if (!files.length) return Buffer.alloc(0);
  // The agent can stage or commit changes. Give patch collection its own index so that
  // only the captured paths are present, independent of its index and current branch.
  const fileList = path.join(stage.directory, 'repair-paths');
  fs.writeFileSync(fileList, files.join('\0') + '\0');
  const env = { ...git.environment(), GIT_INDEX_FILE: path.join(stage.directory, 'repair.index') };
  await run(['read-tree', baseline], env);
  await run(['--literal-pathspecs', 'add', '--all', '--force', `--pathspec-from-file=${fileList}`, '--pathspec-file-nul'], env);
  return run(['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', baseline], env);
}

async function stageGrader(ctx, directory) {
  const tree = path.join(directory, 'grader');
  await git.materialize(ctx.repo.directory, ctx.plan.grader.ref, tree, ctx.signal);
  return checkedPath(tree, ctx.repo.projectPath, ctx.plan.grader.path);
}

async function agentRepair(ctx, stage, selected) {
  const { result, project, directory, workTree, env } = stage;
  const signalOptions = ctx.signal ? { signal: ctx.signal } : {};
  const importOut = recordOutput(result.artifacts, ctx.outputDir, stage.artifacts, 'import', 'log');
  const importErr = recordOutput(result.artifacts, ctx.outputDir, stage.artifacts, 'importErrors', 'log');
  if (ctx.plan.grader.kind === 'node') fs.rmSync(checkedPath(project, ctx.plan.grader.path), { force: true });
  const imported = await ctx.runAgent(engineExecutable(ctx.plan.godot, true), ['--headless', '--path', project, '--import'],
    project, env.game, importOut, importErr, ctx.plan.timeout, signalOptions);
  stopIfRequested(ctx.signal);
  if (imported.timedOut) { result.error = 'Godot import exceeded the deadline.'; return 'timeout'; }
  if (imported.code !== 0) { result.error = 'The starting project failed to import.'; return 'setup-error'; }
  const baseline = await commitStartingCopy(workTree, ctx.signal);
  let launchRequested = false;
  let agent;
  try {
    launchRequested = true;
    const { stdout } = await hostCommand(ctx, [stage.cli, '--json', 'launch', '--headless'], project, env.game, ctx.signal);
    fs.writeFileSync(recordOutput(result.artifacts, ctx.outputDir, stage.artifacts, 'readiness', 'log'), stdout);
    result.setupSeconds = elapsed(stage.started);
    stage.phase = 'agent';
    const args = modelArgs(ctx.plan, selected, env.overrides);
    const trace = recordOutput(result.artifacts, ctx.outputDir, stage.artifacts, 'agent', 'jsonl');
    const errors = recordOutput(result.artifacts, ctx.outputDir, stage.artifacts, 'agentErrors', 'log');
    agent = await ctx.modelRunner('codex', args, project, env.agent, trace, errors, ctx.plan.timeout, signalOptions);
    result.seconds = agent.seconds;
    stopIfRequested(ctx.signal);
    const observed = ctx.inspectAgentLog(project, trace, { withGdli: true, prompt: args.at(-1) });
    result.tokens = observed.tokens;
    result.toolCalls = observed.toolCalls;
    result.technicalErrors = observed.technicalErrors;
    if (agent.timedOut) return 'timeout';
    if (agent.code !== 0 || !observed.completed) {
      result.error = observed.failure || `Codex exited with status ${agent.code} before completing.`;
      return 'agent-error';
    }
  } finally {
    if (launchRequested) {
      try { await hostCommand(ctx, [stage.cli, '--json', 'kill'], project, env.game); }
      catch (error) { result.cleanupError = error.message; }
    }
  }
  stage.phase = 'grader';
  stage.gradingStarted = performance.now();
  const repair = await capturedRepair(ctx, stage, baseline);
  const patchFile = recordOutput(result.artifacts, ctx.outputDir, stage.artifacts, 'repair', 'diff');
  fs.writeFileSync(patchFile, repair);
  const gradingTree = path.join(directory, 'grading');
  await git.materialize(ctx.repo.directory, selected.projectRef, gradingTree, ctx.signal);
  const gradingProject = checkedPath(gradingTree, ctx.repo.projectPath);
  if (repair.length) {
    try {
      // Keep git apply in this fresh tree even when the system temp folder is within a checkout.
      await git.run(gradingTree, ['init', '--quiet', '--template='], ctx.signal);
      await git.run(gradingTree, ['apply', '--binary', '--whitespace=nowarn', patchFile], ctx.signal);
    } catch (error) { stopIfRequested(ctx.signal); result.error = error.stderr?.toString('utf8').trim() || error.message; return 'invalid-repair'; }
  }
  const gradingEnv = fixtureEnv(gradingProject, engineExecutable(ctx.plan.godot, false));
  if (ctx.plan.grader.kind === 'gdli') stage.cli = await stageTool(ctx, gradingProject, { toolRef: 'installed' }, directory);
  else stage.graderScript = await stageGrader(ctx, directory);
  try { return await checkFixture(ctx, stage, gradingProject, gradingEnv.game); }
  finally { if (ctx.plan.grader.kind === 'gdli') await hostCommand(ctx, [stage.cli, '--json', 'kill'], gradingProject, gradingEnv.game).catch(() => {}); }
}

async function runSide(ctx, side, attempt) {
  const selected = ctx.plan[side];
  const directory = path.join(ctx.scratch, `${side}-${attempt}`);
  const artifacts = path.join(ctx.outputDir, `${side}-${attempt}`);
  const workTree = path.join(directory, 'project');
  const result = { side, attempt, projectRef: selected.projectRef, toolRef: selected.toolRef, artifacts: {} };
  const stage = { directory, artifacts, workTree, result, started: performance.now(), phase: 'setup' };
  fs.mkdirSync(artifacts, { recursive: true });
  try {
    await git.materialize(ctx.repo.directory, selected.projectRef, workTree, ctx.signal);
    stage.project = checkedPath(workTree, ctx.repo.projectPath);
    stage.env = fixtureEnv(stage.project, engineExecutable(ctx.plan.godot, false));
    if (ctx.plan.mode === 'agent' || ctx.plan.grader.kind === 'gdli') stage.cli = await stageTool(ctx, stage.project, selected, directory);
    if (ctx.plan.mode === 'agent') result.outcome = await agentRepair(ctx, stage, selected);
    else {
      result.setupSeconds = elapsed(stage.started);
      stage.phase = 'grader';
      stage.gradingStarted = performance.now();
      await compareProbe(ctx, stage);
    }
  } catch (error) {
    result.outcome = ctx.signal?.aborted ? 'cancelled' : `${stage.phase}-error`;
    if (result.outcome !== 'cancelled') result.error = error.stderr?.toString('utf8').trim() || error.message;
  } finally {
    result.setupSeconds ??= elapsed(stage.started);
    if (stage.gradingStarted !== undefined) result.gradingSeconds = elapsed(stage.gradingStarted);
    const cleanup = performance.now();
    try { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }); }
    catch (error) { result.cleanupError ??= error.message; }
    result.cleanupSeconds = elapsed(cleanup);
    result.totalSeconds = elapsed(stage.started);
  }
  return result;
}

async function executeRun(root, plan, { outputDir, signal, onAttempt, modelRunner } = {}) {
  stopIfRequested(signal);
  const [{ runAgent }, { inspectAgentLog }] = await Promise.all([import('./process.mjs'), import('./metrics.mjs')]);
  const repo = git.repository(root);
  const artifacts = path.resolve(outputDir);
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gdli-benchmark-'));
  const results = [];
  const ctx = { repo, plan, outputDir: artifacts, signal, scratch, runAgent, inspectAgentLog, modelRunner: modelRunner || runAgent };
  let outcome;
  try {
    if (plan.installedDigest) {
      ctx.installedSnapshot = path.join(scratch, 'installed-gdli');
      copyAddon(installedAddon, ctx.installedSnapshot);
      if (addonDigest(ctx.installedSnapshot) !== plan.installedDigest) throw new Error('The installed GDLI build changed after submission. Create a new run.');
    }
    if (plan.grader.kind === 'node' && plan.mode !== 'agent') ctx.graderScript = await stageGrader(ctx, scratch);
    for (let attempt = 1; attempt <= plan.attempts && !signal?.aborted; attempt++) {
      for (const side of attempt % 2 === 1 ? ['baseline', 'candidate'] : ['candidate', 'baseline']) {
        if (signal?.aborted) break;
        const result = await runSide(ctx, side, attempt);
        results.push(result);
        await onAttempt?.(result);
      }
    }
    const passed = !signal?.aborted && results.length === plan.attempts * 2 && results.every(result =>
      !result.cleanupError && result.outcome === (plan.mode === 'verify' && result.side === 'baseline' ? 'fail' : 'pass'));
    outcome = { passed, attempts: results };
  } finally {
    try { await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }); }
    catch (error) {
      if (outcome) outcome.cleanupError = error.message;
      else console.warn(`Unable to remove the benchmark workspace: ${error.message}`);
    }
  }
  return outcome;
}

module.exports = { normalizeCase, prepareRun, executeRun };
