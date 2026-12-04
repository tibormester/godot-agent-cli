# GDLI CLI guide

Run these commands from the folder containing `project.godot`. If you installed the addon through Godot, you can use `node addons/godot_agent_cli/cli/bin/gdli.js` in place of `gdli`. For installation and plugin activation, see the [addon quickstart](../README.md).

## Review GDLI usage

Enable the recorder once in your project. Give the first command in a run a short purpose when it helps explain what you want to find out.

```sh
gdli traces enable
gdli --intent "Find which control opens the inventory" inspect --editor --ui
gdli traces report
gdli traces view --context
```

`view` prints the path of a standalone HTML report. Open a burst to see the elapsed time from its first command, the invocation with arguments, target, execution time and outcome. Blue, orange and purple identify game, editor and both. The duration bands begin at 0, 10, 100 and 1,000 ms. Long command previews expand in place. Older recordings can show only the command name.

Bursts, packets, patterns, findings and chats have stable three-word names. Copy a name from the report anywhere the corresponding ID is accepted. JSON keeps canonical IDs for scripts and citations. If a name matches two IDs, the CLI lists both so you can select one explicitly. Text and JSON summaries omit individual commands until you select a burst.

```sh
gdli traces report --thread current
gdli traces report --trends
gdli traces report --focus P-id --json
gdli traces show B-id,B-other --outcome error
gdli traces show B-id --rows 20 --offset 20
gdli traces show B-id --context --full-commands
gdli traces report --expand B-id,B-other --collapse B-other
gdli traces report --exclude B-id
```

A burst groups calls from the same shell invocation, then nearby activity in the same chat. It can include an entire test script. The default report shows development traffic. Set `GDLI_TRACE_SOURCE=test` on your test runner so all its child processes inherit the label. Use `experiment` for reproductions and `review` for maintenance runs. Select a source with `--source`. Weekly trends cover observed calls and identified chats. A missing chat ID remains unattributed.

### Explain the purpose of a burst

Put `--intent "Check that the combat preview leaves AP unchanged"` on a launch or the first GDLI command for that question. Within the project, tracing source, Codex chat and GDLI playtest, later calls inherit the label. Change it when the goal changes. An untagged launch starts a fresh run, and `--intent=` clears the current label. Outside Codex, a named `GDLI_SESSION` carries intent between commands. An unnamed terminal run labels only the tagged invocation. Labels can contain up to 240 characters.

`gdli traces show B-id --context` matches shell call IDs in the local Codex chat. Use `gdli traces view --context` for the offline HTML version. The burst title prefers the stated intent. Without a tag, the Codex summary quotes up to 160 characters from the public agent update preceding the first matched shell call, with the user request and shell status as fallbacks. Building the report requires no model call.

Expand the burst to read public agent updates and any Codex-provided reasoning summaries alongside the commands. An update between a failed shell call and a retry appears once, in that gap. When one shell script runs several GDLI commands, its updates appear around the group. A command can have no accompanying message. The report marks partial or missing transcript matches. Filtered and paged command views keep the notes anchored to the visible commands. In expanded JSON, inline notes in `context.evidence` carry their transcript line, `anchorEventId`, and `position` before or after that command. The same array includes sampled request and shell-result citations. Context lookup runs on demand using the active or archived sessions under `CODEX_HOME` (default `~/.codex`).

To preserve a conclusion about how the agent used a result, cite its packet and bursts with `gdli traces record --file finding.json --context`. That finding keeps a copy of the linked excerpts alongside the claim. A reviewer can check or correct the interpretation after the original transcript is gone.

### Review an evidence packet

1. A runner can check `gdli traces due --json` after a sprint, commit, or scheduled wake-up. Read `data.ready`. The default triggers are 30 new bursts across three identified chats, or a recurring error across three chats. Override the volume thresholds with `--min-bursts` and `--min-threads`. Use `--feature LABEL` to check for fresh evidence after a feature delivery. An explicit `prepare` can start a smaller pilot.
2. Run `gdli traces prepare` to freeze new events and their burst membership. Repeating the command resumes the open packet. Use `gdli traces report --packet E-id` or `gdli traces show B-id --packet E-id` to revisit the same evidence after live logs rotate. The [investigation skill](../skills/gdli-review-evidence/SKILL.md) covers isolated experiments and importing their evidence before removing a worktree.
3. Use `gdli traces record --file finding.json` to save a claim with its evidence. The input has `claim`, `packetId`, and one or more `burstIds`. A human can append a correction with `gdli traces correct F-id --note "reason"`. Open the full history with `gdli traces findings F-id` or regenerate `gdli traces view --packet E-id`. Finish examining a batch with `gdli traces finish E-id`, including when no change is justified.
4. Use the [reconciliation skill](../skills/gdli-reconcile-improvements/SKILL.md) for a decision and the [independent review skill](../skills/gdli-check-improvement/SKILL.md) to check the candidate against a trusted base. `gdli traces health --base REF` measures changes in code, instructions, tests, dependencies and the maintainer standards. The reviewer records a keep, simplify or reject verdict and can revisit it after later development use.

For headless runs, `gdli traces next --json` returns a single skill prompt when work is due. It also finds unfinished decisions and reviews after intake closes. A human correction reopens reconciliation. A runner can execute the following PowerShell from the project on each wake-up. Configure it for one run at a time per project. Each invocation starts a fresh agent for one stage and inherits your Codex configuration.

```powershell
$job = (gdli traces next --json | ConvertFrom-Json).data
if ($job.ready) { $job.prompt | codex exec - }
```

### Storage and scope

Capture is off until enabled. `gdli traces disable` stops future capture. `GDLI_TRACE=1` or `0` overrides the project preference for a process. The recorder stores metadata under `.gdli/traces/`; keep `.gdli/` local and ignored by version control. Live events have a 30-day window. Saved packets, findings and generated reports remain available until you remove them. Review traffic is excluded from capture for the `traces` commands themselves.

The recorder reconstructs `gdli …` from the arguments Node received, including paths, parameters and inline scripts. Shell wrappers, original quoting and the contents of script files are unavailable. Common credential flags have their values masked. Other arguments, intent labels and transcript excerpts can contain project data. A generated HTML report embeds its expanded content, including linked excerpts when requested. GDLI's older `failures.log` separately records arguments and error messages. Tool stdout and private model reasoning are outside the report. Custom command authorship and task success require evidence beyond call counts.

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

The click goes through Godot’s input system. Its diff lists added and removed node paths, plus changed properties with their old and new values. For a button that opens a menu, look for the menu’s `visible` property changing to `true` or a new menu node. Open the two screenshots to check what appeared on screen. Screenshots use WebP by default. To save a PNG, use `--format png --out after.png`.

For a keyboard interaction, use `gdli key Space`. Use `gdli help drag` for dragging between nodes and `gdli help act` for actions defined in the project’s Input Map.

## Compare changes across several actions

Before starting a sequence, run `gdli inspect --game --mark before_action`. Play through the sequence, then run `gdli inspect --game --diff before_action`. Both commands must target the same running instance. Use `gdli mark --game` to list its checkpoints. Reusing a name replaces the checkpoint.

| When you need to | Use |
| --- | --- |
| See what a single action changed | Append `--diff` to the action. Add `--data` to include its ordinary result. |
| Give the game time to update before a diff or mark | `--ticks 2` waits two idle frames, `--physics 2` waits two physics frames, or `--time 0.5` waits half a second. |
| Exclude a changing subtree from one diff | `--ignore "HUD/Clock"` with the path or glob from your scene. |
| Exclude it throughout the session | `gdli ignore add HUD/Clock`. List exclusions with `gdli ignore list` and restore the subtree with `gdli ignore remove HUD/Clock`. |

## Connect to the editor or game

The editor plugin and the game’s autoload listen on `127.0.0.1` when you use the Godot editor binary. GDLI trusts local clients to run commands, including GDScript. Direct remote access is unsupported. Exported games skip server startup in both debug and release builds.

The CLI finds the project’s port files in `.gdli/`. Most commands use the game when it is running and fall back to the open editor scene. Use `--game` or `--editor` to choose a mode, or `--port <number>` to send command discovery and execution to a specific local instance. Player input runs in the game. File commands and `scene save` normally go to the editor.

You can start and stop a scene with Godot’s usual editor controls. GDLI can also launch the `godot` executable on your PATH. To select a particular installation, set `GODOT_BIN` to the full path of its executable or pass `--godot`. Keep the CLI and the project’s addon updated together. On launch, the addon must confirm its launch ID, process ID, mode, and port before the CLI reports readiness.

| Task | Command |
| --- | --- |
| Launch the project’s main scene | `gdli launch` |
| Launch a specific scene | `gdli launch --scene res://levels/arena.tscn` (use your scene’s path) |
| Play the current scene through the editor | `gdli launch --in-editor` |
| Stop a game started through the editor | `gdli kill --in-editor` |
| Stop a standalone game launched by GDLI | `gdli kill --game` |

If a command needs a live process, GDLI can launch one automatically. With the game and editor closed, bare `eval` starts a headless game. Use `--headless` to request that mode for another command. An existing session in the selected mode takes precedence. Pass `--timeout 10s` to allow ten seconds per request to connect and receive a complete response. Use `--timewarning 5s` for a progress warning. These flags accept `ms`, `s`, and `m`, and can be set on `launch` as session defaults. Requested settle time for `--diff` or `--mark` is added to both budgets.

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

`gdli check` compiles the project’s GDScript files from disk. It prints `ok` on success or lists failing files and exits with code 1. It can use a running instance or start Godot headlessly. Failed CLI commands appear in `.gdli/failures.log` for the default session and `.gdli/sessions/<name>/failures.log` for named sessions.

Use `eval` for a question about live state. These commands count the open scene’s immediate children, save the expression under a name, and run it again.

```sh
gdli eval --editor 'root.get_child_count()'
gdli eval --editor --save child_count 'root.get_child_count()'
gdli eval --editor '@child_count'
```

Saved expressions live in the project’s `.gdli/handles/`. Use `gdli eval --list` to list them. For longer scripts, use `gdli eval --file res://path/to/script.gd` with your file’s path. The default entry point is `run()` or `run(argv)`. Use `--entry` for a different function. Scripts can access the scene as `root` and call synchronous GDLI verbs on the same instance with `gdli("verb args")`.

## Find commands and extensions

With the editor or game open, `gdli verbs` lists the enabled commands, including project plugins. Run `gdli help <verb>` for its arguments and supported flags. Add `--json` to get machine-readable output.

| Task | Commands to explore |
| --- | --- |
| Work with scenes and nodes | `scene tree`, `scene load`, `scene save`, `node get`, `node set`, `node add`, `node call` |
| Send input | `click`, `drag`, `release`, `hover`, `scroll`, `key`, `act`, `enter text` |
| Explore Godot classes or project files | `class list`, `class info`, `file list`, `file read` |
| Choose which modules are available | `gdli config`, `gdli config --disable eval`, `gdli config --enable eval` |

Module settings persist in the addon’s `config.json` and apply live. To add a project-specific command, follow the [plugin authoring guide](docs/PLUGINS.md).

## Use GDLI with a coding agent

The addon includes skills for [development and debugging](../skills/gdli-develop-debug/SKILL.md), [playtesting](../skills/gdli-playtest-review/SKILL.md), and [extending GDLI](../skills/gdli-maintain-extend/SKILL.md). Point your agent at `addons/godot_agent_cli/skills/` or copy the skill folders into its project skills directory. For a first task, ask it to open a menu through player input and show you the screenshot and scene diff.
