const META_VERBS = new Set(['launch', 'status', 'kill', 'check', 'logs', 'install', 'help', 'verbs', 'benchmark']);

const CLI_DETAILS = {
  launch: ['Start a Godot game or editor in this session.', '[--game|--editor] [--scene PATH] [--headless|--foreground] [--in-editor] [--godot PATH]', '--headless'],
  status: ['Show the Godot processes in this session.', '[PROJECT]', ''],
  kill: ['Stop GDLI-owned Godot processes in this session.', '[--game|--editor|--both|--in-editor]', ''],
  check: ['Compile-check GDScript from disk with a connected Godot instance or headlessly. Returns failing paths and available file, line, and message diagnostics.', '[--game|--editor] [--json]', '--json'],
  logs: ['Read recent Godot process output in the current session.', '[--tail N] [--game|--editor]'],
  install: ['Copy the bundled add-on to a Godot project.', '[PROJECT]'],
  benchmark: ['Save cases and submit on-demand project benchmarks.', '[COMMAND] [--project DIR] [--json]'],
  help: ['Show available commands or the help for a specific command.', '[COMMAND] [--offline]', ''],
  verbs: ['List built-in verbs offline and enabled project verbs when Godot is connected. Use --headless for one-shot project discovery.', '[--offline|--headless]', ''],
};

function printOk(data, json, env, showData) {
  const diff = env && env.diff;
  const marked = env && env.marked;
  const warning = env && env.warning;
  // When a diff was requested, the diff IS the answer — suppress the verb's own data dump
  // (e.g. inspect's whole-scene snapshot) unless --data asks for it.
  const withData = showData || diff === undefined;
  if (json) {
    const out = { ok: true };
    if (withData) out.data = data;
    if (diff !== undefined) out.diff = diff;
    if (marked !== undefined) out.marked = marked;
    if (warning !== undefined) out.warning = warning;
    process.stdout.write(JSON.stringify(out) + '\n');
  } else {
    if (withData) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    if (diff !== undefined) process.stdout.write('diff:\n' + JSON.stringify(diff, null, 2) + '\n');
    if (marked !== undefined) process.stdout.write(`marked: ${marked}\n`);
  }
}

function printErr(code, message, json) {
  if (json) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code, message } }) + '\n');
  } else {
    process.stderr.write(`error: ${code}: ${message}\n`);
  }
}

// Plain text (already-formatted lines from meta verbs); honors --json by wrapping.
function printLine(line, json, data) {
  if (json) {
    process.stdout.write(JSON.stringify({ ok: true, data: data !== undefined ? data : line }) + '\n');
  } else {
    process.stdout.write(line + '\n');
  }
}

function renderRegistry(registry) {
  const byModule = {};
  for (const v of registry) {
    (byModule[v.module] = byModule[v.module] || []).push(v);
  }
  const out = [];
  for (const mod of Object.keys(byModule).sort()) {
    out.push(`\n${mod}`);
    for (const v of byModule[mod].sort((a, b) => a.name.localeCompare(b.name))) {
      out.push(`  ${v.name}  [${v.target}]  ${v.help}`);
    }
  }
  return out.join('\n').trim();
}

function renderVerbHelp(v) {
  const out = [`${v.name}  [${v.target}]  ${v.help}`];
  if (v.args && v.args.length) {
    out.push('args:');
    for (const a of v.args) {
      const req = a.required ? ' (required)' : '';
      const def =
        a.default !== undefined && a.default !== null && a.default !== ''
          ? ` [default: ${JSON.stringify(a.default)}]`
          : '';
      out.push(`  ${a.name} <${a.type}>${req}${def}  ${a.help || ''}`);
    }
  }
  if (Array.isArray(v.examples) && v.examples.length) {
    out.push('Examples');
    for (const example of v.examples) out.push(`  gdli ${v.name} ${example}`.trimEnd());
  }
  return out.join('\n');
}

const UNIVERSAL_FLAGS = `Universal flags (work on any verb):
  --diff [mark]     whole-scene delta before/after the command (or vs a named mark). Replaces the
                    verb's normal output; add --data to show both.
  --mark <name>     save the post-command scene as a checkpoint ('gdli mark' lists them; re-marking
                    the same name overwrites).
  --ticks <n>       wait n idle frames after the command. default 0
  --physics <n>     wait n physics frames instead.
  --time <s>        wait s seconds instead.
                    Choose one wait mode; --diff/--mark capture after the wait.
                    The synchronous eval gdli() bridge rejects wait flags.
  --ignore <glob>   drop matching scene-relative paths from the diff (one-shot; e.g. Mover, UI/*).
  --data            show the verb's own data even when --diff is present.
  --headless        if nothing's running, spawn a transient HEADLESS instance for this command only
                    (no window) and stop it after. Bare eval does this by default when no instance is up.
  --timeout <dur>   stop waiting after dur (e.g. 500ms, 5s, 2m; bare numbers are seconds).
  --timewarning <dur>  warn after dur while still waiting. Use 0 to disable.
                    Requested settle time is added to both budgets.
  --intent <text>   label the run in local traces (e.g. gdli --intent "Verify the inventory fix" launch).
                    Before the verb is unambiguous. After a project-specific switch, use --intent=text.
  --json            machine-readable single-line output.
  --game / --editor / --port <n>   force the target instance.`;

const STATIC_USAGE = `gdli — Godot Agent CLI

usage: gdli <verb> [args] [global flags]

Set GDLI_SESSION once per shell to run named sessions in parallel (default: default).
  PowerShell: $env:GDLI_SESSION = 'inventory'    Bash/Zsh: export GDLI_SESSION=inventory

Most runtime verbs launch Godot when needed. They use the game by default and the editor for
editor-only commands. Bare eval defaults to a transient headless run.
  gdli launch [--game|--editor] [--scene <path>] [--godot <path>]   default: game
      [--headless | --foreground]                                 no window or normal focus and placement
      [--timeout <dur>] [--timewarning <dur>]                       save session defaults
  gdli launch --in-editor                                    open editor if needed, then play its scene
  gdli status [path]                                         report what's running for a project
  gdli kill [--both|--all|--editor|--game|--in-editor]       default: both processes

Set up the addon in your Godot project:
  gdli install [dir]                                         install the core and Evolution add-ons (default: cwd)

Other:
  gdli check                                                 compile-check every .gd -> 'ok' or errors
  gdli logs [--tail <n>] [--game|--editor]                   recent Godot stdout/stderr (default: 50 lines)
  gdli traces dashboard                                      browse playtests and evidence in a browser
  gdli traces help                                           record local calls and review evidence
  gdli benchmark help                                        compare project revisions, GDLI builds, or prompts

Client-meta verbs (work offline):
  launch, status, kill, check, logs, install, help, verbs, traces, benchmark

Use 'gdli verbs' to list commands or 'gdli help <verb>' for details and examples. Both use built-in
help when Godot is offline and discover project verbs while Godot is running. Add --offline to
either command to read only the bundled reference. --godot/--scene apply to 'gdli launch' only.

${UNIVERSAL_FLAGS}`;

module.exports = { META_VERBS, CLI_DETAILS, printOk, printErr, printLine, renderRegistry, renderVerbHelp, STATIC_USAGE, UNIVERSAL_FLAGS };
