# GDLI CLI guide

Run these commands from the folder containing `project.godot`. If you installed the addon through Godot, you can use `node addons/godot_agent_cli/cli/bin/gdli.js` in place of `gdli`. For installation and plugin activation, see the [addon quickstart](../README.md).

## Benchmark project changes

Open **Benchmarks → Cases** in `gdli traces dashboard` to save a check for your project. Pick a starting Git revision and enter the grading command and its expected outcome. For a historical bug, add the known fixed revision and an initial prompt describing the symptom. A prompt variant can be text or a file at a Git ref. Run **Verify a case** first to check that the grader reproduces the bug and recognizes the fix without calling a model.

Use **Compare commits** to run the grader against two project revisions. Use **Compare agent runs** to start both sides from the same project revision and vary the GDLI build or a saved prompt. A Node grader runs a project-owned script at the selected revision with its working directory set to the tested fixture. A GDLI grader can check an exit code and compare values in the command's JSON response. Choose a trusted script and revision when configuring a grader. Agent runs use a signed-in Codex CLI.

The dashboard previews resolved revisions before submission. Git refs are resolved in the project's repository. Enter `installed` as the GDLI ref to use the current installation. For GDLI commit checks, leaving the tool ref blank uses the build at each project revision when available. Each project can run one benchmark at a time. The dashboard records each attempt, including logs, any submitted repair, and time spent in setup, agent execution, grading, and cleanup. Run and case records stay under `.gdli/benchmarks/`. Review traces and patches before sharing them because they can include project source and prompts.

The comparison shows passes over scored attempts and median times for each side. Timeouts, execution errors, invalid repairs, and cancellations are listed outside the scored totals. Open **View attempts** to inspect the individual outcomes and artifacts.

```sh
gdli benchmark cases --json
gdli benchmark save inventory-case.json
gdli benchmark verify inventory --wait
gdli benchmark compare inventory --baseline main --candidate fix-inventory --wait
gdli benchmark run inventory --baseline-prompt short --candidate-prompt steps --wait
gdli benchmark status
```

Use `gdli benchmark help` for the full command list. Omit `--wait` to get a run ID immediately. Use `gdli benchmark status RUN` to view it or `gdli benchmark cancel RUN` to request cancellation.

For a model-free probe, save this as a case and compare two project refs. It checks whether GDLI can compile the project's scripts from disk.

```json
{
  "id": "compile-check",
  "title": "Compile project scripts",
  "projectRef": "HEAD",
  "grader": {"kind": "gdli", "args": ["check"], "exitCode": 0}
}
```

## Inspect a scene

Open a scene in the Godot editor, then run:

```sh
gdli status
gdli inspect --editor --depth 1
```

`status` shows which processes are up. In the inspection, `.` is the scene root. Each child appears under its scene-relative path with its Godot type, properties, and a reference such as `@e2`. References stay with a live node across inspections and renames. Inspect again when a scene changes to find its new nodes.

| To see | Command |
| --- | --- |
| The hierarchy of the open scene | `gdli scene tree --editor` |
| A subtree | `gdli inspect --root Player` (replace `Player` with a path in your scene) |
| All stored properties of each node | `gdli inspect --full` |
| Visible controls and their screen rectangles | `gdli inspect --game --ui` |

## Playtest an interaction

Run a scene with a button from the editor. List its visible controls and take a picture of the starting state.

```sh
gdli inspect --game --ui
gdli screenshot --game --out before.webp
```

Find the button by its path or `props.text`. If its `ref` is `@e4`, use the following commands. Substitute the reference from your own output.

```sh
gdli click --ref '@e4' --diff --ticks 1
gdli screenshot --game --out after.webp
```

The click goes through Godot’s input system. Its diff lists added and removed node paths, plus changed properties with their old and new values. For a button that opens a menu, look for the menu’s `visible` property changing to `true` or a new menu node. Open the two screenshots to check what appeared on screen. Screenshots use WebP by default. To save a PNG, use `--format png --out after.png`. `--path` is accepted as a synonym for `--out`.

For a keyboard interaction, use `gdli key Space`. Use `gdli help drag` for dragging between nodes and `gdli help act` for actions defined in the project’s Input Map.

## Compare changes across several actions

Before starting a sequence, run `gdli inspect --game --mark before_action`. Play through the sequence, then run `gdli inspect --game --diff before_action`. Both commands must target the same running instance. Use `gdli mark --game` to list its checkpoints. Reusing a name replaces the checkpoint.

| When you need to | Use |
| --- | --- |
| See what a single action changed | Append `--diff` to the action. Add `--data` to include its ordinary result. |
| Give the game time to update after a command | `--ticks 2` waits two idle frames, `--physics 2` waits two physics frames, or `--time 0.5` waits half a second. Choose one mode. Snapshots are optional and happen after the wait. |
| Exclude a changing subtree from one diff | `--ignore "HUD/Clock"` with the path or glob from your scene. |
| Exclude it throughout the session | `gdli ignore add HUD/Clock`. List exclusions with `gdli ignore list` and restore the subtree with `gdli ignore remove HUD/Clock`. |

## Wait for a game condition

Use `wait` when an effect can take a variable number of frames. It returns `met` and `waited_seconds`. A condition that stays false until the deadline returns `met: false`.

| Wait for | Example |
| --- | --- |
| A node to appear | `gdli wait HUD/Inventory --within 5` |
| A property to equal a value | `gdli wait HUD/Inventory --property visible --equals true` |
| An upcoming signal on a live node | `gdli wait Player --signal died --within 10` |
| A GDScript expression to return true | `gdli wait --until 'root.get_child_count() > 0'` |

Paths are relative to the current scene. Use a live `@ref` for a node you already found. Signal and property waits default to the scene root if you omit the path. Conditions have five seconds by default. `--within` accepts zero to 60 seconds, and zero checks once. The CLI adds this budget to the request timeout. For expressions, `root` is the current scene, `target` is the chosen node or the root, and `gdli()` can call a synchronous verb. Keep expressions short and free of side effects because GDLI evaluates them every frame.

Signal waits subscribe to the next emission and need an unpaused game. To check a result that may already have happened, wait for a node or property. To compare a delayed result with an earlier scene, record a mark before the action and add `--diff before_action --data` to the wait. `--data` keeps the condition result alongside the diff.

## Connect to the editor or game

The editor plugin and the game’s autoload listen on `127.0.0.1` when you use the Godot editor binary. GDLI trusts local clients to run commands, including GDScript. Direct remote access is unsupported. Exported games skip server startup in both debug and release builds.

The CLI finds the project’s port files in `.gdli/`. Most commands use the game when it is running and fall back to the open editor scene. Use `--game` or `--editor` to choose a mode, or `--port <number>` to send command discovery and execution to a specific local instance. Player input runs in the game. File commands and `scene save` normally go to the editor.

You can start and stop a scene with Godot’s usual editor controls. GDLI can also launch the `godot` executable on your PATH. To select a particular installation, set `GODOT_BIN` to the full path of its executable or pass `--godot`. Keep the CLI and the project’s addon updated together. On launch, the addon must confirm its launch ID, process ID, mode, and port before the CLI reports readiness.

| Task | Command |
| --- | --- |
| Launch the project’s main scene | `gdli launch` |
| Open a game normally for local play | `gdli launch --foreground` |
| Launch a specific scene | `gdli launch --scene res://levels/arena.tscn` (use your scene’s path) |
| Play the current scene through the editor | `gdli launch --in-editor` |
| Stop a game started through the editor | `gdli kill --in-editor` |
| Stop a standalone game launched by GDLI | `gdli kill --game` |

For standalone launches, GDLI requests a windowed game at the configured size and tries to keep focus on your current app. It places the game on a secondary display with enough space or leaves a corner visible at the right edge of the primary display. Window managers control final placement. If Godot skips GDLI’s temporary startup settings, such as when the project supplies its own `override.cfg`, the window may take focus before the add-on loads. Games can explicitly capture the mouse or change their window settings.

`gdli launch --foreground` uses Godot’s normal window behavior. Put the flag before another command, as in `gdli --foreground inspect`, to use that behavior if the command starts a new game. Editor runs use the editor’s own play settings.

If a command needs a live process, GDLI can launch one automatically. With the game and editor closed, bare `eval` starts a headless game. Use `--headless` to request that mode for another command. An existing session in the selected mode takes precedence. Pass `--timeout 10s` to allow ten seconds per request to connect and receive a complete response. Use `--timewarning 5s` for a progress warning. These flags accept `ms`, `s`, and `m`, and can be set on `launch` as session defaults. Requested settle time is added to both budgets, including when no snapshot is requested. The synchronous `gdli("command")` bridge in eval scripts rejects wait flags before executing the inner command.

### Run parallel sessions

Open two terminals in the same project. Set `GDLI_SESSION` once in each shell, then run `gdli launch` in both.

| Shell | Terminal 1 | Terminal 2 |
| --- | --- | --- |
| PowerShell | `$env:GDLI_SESSION = 'inventory'` | `$env:GDLI_SESSION = 'combat'` |
| Bash or Zsh | `export GDLI_SESSION=inventory` | `export GDLI_SESSION=combat` |

Run `gdli status` in either terminal to see its session name. In terminal 1, `gdli inspect` reads the inventory game and `gdli kill --game` stops it. The combat game keeps running in terminal 2. Each session can have one game and one editor. Sessions in the same project share project files, saved eval expressions, and module settings.

Running `gdli launch` again in the same session reuses the instance for that mode and prints a warning. Its original scene and launch settings stay in effect. In scripts, `gdli launch --json` reports `data.reused`, `data.pid`, and `data.port`.

Session names are 1–48 characters. Start with a lowercase letter or digit. The remaining characters can also include hyphens and underscores. The names `con`, `prn`, `aux`, `nul`, `com1` through `com9`, and `lpt1` through `lpt9` are reserved. Clear the variable or set it to `default` to return to the project's default session.

## Check scripts and run GDScript

`gdli check` compiles the project’s GDScript files from disk using a running instance or headless Godot. It prints `ok` on success. A compile failure exits with code 1 and reports failing paths and Godot’s diagnostics. Use `gdli check --json` for the `diagnostics` array, with `file`, `line`, and `message` fields. Godot may omit a line for errors without a source location. Failed CLI commands appear in `.gdli/failures.log` for the default session and `.gdli/sessions/<name>/failures.log` for named sessions.

Use `gdli class info CharacterBody2D` or `gdli class info MyPlayer` to look up a built-in class or a project `class_name`. The result includes inheritance, properties, methods, signals, and constants. Add `--filter velocity` to focus on matching member names.

`gdli logs [--tail <n>]` prints the spawned Godot process’s own stdout/stderr — engine warnings, script `print()`/`push_error()` output, and crash text — not GDLI’s own command log. It auto-routes like other commands: the running game if one is up, else the running editor, else whichever of the two logged most recently (useful right after a crashed launch). `--tail` defaults to 50 lines; pass `--game`/`--editor` to pick a mode explicitly. These logs live at `.gdli/launch-game.log` / `.gdli/launch-editor.log` (or under `.gdli/sessions/<name>/` for a named session) and are overwritten each time that mode is launched.

Use `eval` for a question about live state. These commands count the open scene’s immediate children, save the expression under a name, and run it again.

```sh
gdli eval --editor 'root.get_child_count()'
gdli eval --editor --save child_count 'root.get_child_count()'
gdli eval --editor '@child_count'
```

Saved expressions live in the project’s `.gdli/handles/`. Use `gdli eval --list` to list them. For longer scripts, use `gdli eval --file res://path/to/script.gd` with your file’s path. The default entry point is `run()` or `run(argv)`. Use `--entry` for a different function. Scripts can access the scene as `root` and call synchronous GDLI verbs on the same instance with `gdli("verb args")`.

## Find commands and extensions

Run `gdli verbs` to list commands, `gdli help input` to list an area, or `gdli help <verb>` for arguments and examples. The built-in catalog works with Godot closed. With an editor or game open, the commands use its live registry, including enabled project verbs. Use `gdli verbs --headless` to discover project verbs through a one-shot headless game when Godot is closed. Add `--offline` to use the built-in catalog without connecting or `--json` for machine-readable output.

Run `gdli traces dashboard` and open **Documentation** to read the bundled guides and browse commands by module. Expand a command to see its arguments and edit or run its example. The bottom chevron opens a persistent shell in the project directory. Use Enter to send a command. GDLI commands in the shell use the dashboard’s named GDLI session.

The dashboard uses headless Godot to read project modules and can also use the registry of a running game or editor. Use **Reload command reference** after changing a module. To run gameplay commands, start an instance from the terminal with `gdli launch --headless` or `gdli launch --editor`.

| Task | Commands to explore |
| --- | --- |
| Work with scenes and nodes | `scene tree`, `scene load`, `scene save`, `node get`, `node set`, `node add`, `node call` |
| Send input | `click`, `drag`, `release`, `hover`, `scroll`, `key`, `act`, `enter text` |
| Explore Godot classes or project files | `class list`, `class info`, `file list`, `file read` |
| Choose which modules are available | `gdli config`, `gdli config --disable eval`, `gdli config --enable eval` |

Module settings persist in the addon’s `config.json` and apply live. To add a project-specific command, follow the [plugin authoring guide](docs/PLUGINS.md).

## Use GDLI with a coding agent

The addon includes skills for [development and debugging](../skills/gdli-develop-debug/SKILL.md), [playtesting](../skills/gdli-playtest-review/SKILL.md), and [extending GDLI](../skills/gdli-maintain-extend/SKILL.md). Point your agent at `addons/godot_agent_cli/skills/` or copy the skill folders into its project skills directory. For a first task, ask it to open a menu through player input and show you the screenshot and scene diff.

## Review GDLI usage

GDLI records command metadata locally by default. With a scene open in the editor, run:

```sh
gdli inspect --editor --depth 1
gdli traces dashboard
```

Open the printed local URL and select **Sessions** to follow an agent chat across its bursts, or select a burst to page through its calls. A session timeline interleaves bursts with public Codex messages when matching local history is available. The dashboard server runs in that terminal until you press Ctrl+C. It can browse saved logs with Godot closed. Use **Reviews** to browse prepared packets, findings, and their cited evidence. Run `gdli traces prepare` in a second terminal to freeze a playtest. To export a packet as standalone HTML, use `gdli traces view --packet PACKET` with its printed name.

Argument values are opt-in. For harness setup, transcript excerpts, privacy settings and the evaluator workflow, see the [tracing and evidence guide](docs/TRACING.md).

Enable the bundled Evolution add-on to have agents investigate this evidence, deliver project improvements and verify their predictions against later use. Evolution's CLI reports prediction progress and attempt history. See its [quick start and walkthrough](../../gdli_evolution/README.md).
