# GDLI (Godot Agent CLI)

GDLI lets Godot developers and coding agents playtest a game from the command line. Inspect the live scene, click a control, and see which nodes or properties changed. Capture a screenshot to see the result from the player's perspective.

## Inspect your first scene

Use a Godot 4 project with a saved scene and Node.js 18 or later. Open a terminal in the folder containing `project.godot` and install GDLI.

```sh
npm install --global godot-agent-cli
gdli install .
```

The installer copies two add-ons into the project. Open **Project → Project Settings → Plugins** and enable **Godot Agent CLI** to inspect a saved scene. **GDLI Evolution** has its own switch for autonomous project updates and starts disabled on a fresh install.

```sh
gdli status
gdli inspect --editor --depth 1
```

Look for `editor: up` in the status output. The inspection lists the scene root as `.` and its immediate children by name. Each entry includes its Godot type and a reference such as `@e1`.

You can also install the add-on from Godot's **AssetLib** tab. After enabling it, use the bundled client from your project directory, for example `node addons/godot_agent_cli/cli/bin/gdli.js inspect --editor --depth 1`. [Godot Asset Library listing](https://godotengine.org/asset-library/asset/5295)

## How it works

The add-on runs in both the editor and the game. The CLI discovers them from your project directory. Inspection prefers the running game and otherwise reads the open editor scene. Player input goes to the game.

To run two playtests of the same project, set `GDLI_SESSION` once in each terminal. [Run parallel sessions](addons/godot_agent_cli/cli/README.md#run-parallel-sessions)

To playtest a menu, open its scene and press **F6** to run it. Use `gdli inspect --ui` to list visible controls. If the button you want has the reference `@e4`, use that reference to click it and capture the result.

```sh
gdli click --ref '@e4' --diff --ticks 1
gdli screenshot --out menu.webp
```

The click reports scene changes after one frame. Open `menu.webp` to see what the player saw.

![The example arena shows a coin and a gem in the inventory. Its terminal shows both slot labels changing from Empty.](addons/gdli_plugin_example/docs/assets/demo-diff-workflow.webp)

[Watch the arena demo (WebM)](addons/gdli_plugin_example/docs/assets/demo-autoplay.webm)

## Observe and improve development

GDLI records command metadata locally by default. Run `gdli traces dashboard` from your project folder and open the printed URL to see calls, failures and review findings in your browser. **Sessions** groups bursts by agent chat, with a timeline of related commands and locally available public messages. The local server runs until you press Ctrl+C. Argument values are opt-in.

The bundled, opt-in [GDLI Evolution add-on](addons/gdli_evolution/README.md) uses that evidence to investigate blockers and propose improvements. Changes within the automatic scope can land after an independent check against frozen acceptance criteria. Other changes wait for your approval. `gdli status` warns about waiting proposals; the dashboard's **Evolution** page shows their exact diffs, approval controls and delivered commit history. Later development use monitors the recorded prediction. Enable Evolution separately in Godot's Plugins settings.

## Guides

- [CLI manual](addons/godot_agent_cli/cli/README.md) — launch a scene, compare snapshots, and run GDScript. Use `gdli verbs` to see the commands available in your project.
- [Arena walkthrough](addons/gdli_plugin_example/docs/ARENA.md) — play through a loot drop and inventory change in the example project.
- [Claude Code and Codex setup](addons/godot_agent_cli/cli/docs/MCP.md) — discover GDLI as native tools and receive game screenshots in your chat.
- [Agent skills](addons/godot_agent_cli/skills/) — give a coding agent a workflow for debugging, playtesting, or extending GDLI.
- [Plugin authoring guide](addons/godot_agent_cli/cli/docs/PLUGINS.md) — add commands specific to your game.
- [Review GDLI usage](addons/godot_agent_cli/cli/README.md#review-gdli-usage) — record calls locally, inspect bursts and review experiments with their original evidence.

## Benchmark GDLI locally

Open **Benchmarks** in `gdli traces dashboard` or run `gdli benchmark help` to save cases and submit project checks or agent comparisons on demand. [Project benchmarks](addons/godot_agent_cli/cli/README.md#benchmark-project-changes)

From a source checkout, run `npm run benchmark -- --verify` to check the bundled Arena fixtures without model calls. The repository suite compares tools on reproducible Godot bugs and saves its reports under `.gdli/benchmarks/`. [Run and maintain the repository benchmark](scripts/benchmark/README.md)

## Build the distribution

With Git, npm, and GNU tar on your PATH, run `npm run package` from this checkout. On Windows, use the tar bundled with Git for Windows. The build writes the `godot-agent-cli` npm tarball and Godot Asset Library ZIP under `addons/godot_agent_cli/dist/`. Both include Core and Evolution at matching revisions. The ZIP also includes the example arena. To inspect the npm release before publishing, run `npm run npm:dry-run`.

[MIT license](LICENSE)
