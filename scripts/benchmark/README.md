# GDLI debugging benchmark

The benchmark measures whether an agent can fix a reported Godot bug and how long it takes. Each attempt starts from a fresh project copy. A separate headless Godot process applies and checks the submitted repair. The report records elapsed time, outcomes, token usage when available, and the patch for a style review.

The harness is an optional tool in the source checkout. Its runner, graders, dashboard generator, and Windows process helper live together in `scripts/benchmark/`. Godot skips this directory during project imports. Normal plugin installation, the published npm package, and Asset Library downloads only use the add-on payload. If your project vendors the entire Git checkout and you only need GDLI, use `gdli install .` or AssetLib to install the add-ons directly.

## Run the benchmark

Run from the repository root with Node.js 18.17 or later, npm, Git, and Godot. The fixtures are verified with Godot 4.7. Arena uses the demo already in this repository. For agent runs, install and sign in to the Codex CLI and choose a model your account can access with `--model`. The Windows process helper uses Windows PowerShell.

```powershell
npm run benchmark -- --verify
npm run benchmark
```

`--verify` makes no model calls. It checks the reference fixes and confirms that each injected regression fails its expected assertions. Selecting `elemental` mode also exercises the plugin commands in a running game. The default benchmark runs both arena bugs once with `shell` and once with `gdli` at low reasoning and a two-minute deadline. Use `--cases` to keep an iteration small.

```powershell
npm run benchmark -- --cases inventory-rejection --modes shell,gdli --model gpt-5.6-sol --reasoning low --timeout 90 --retries 1
```

Select `--suite elemental` for Elemental Delivery or `--suite all` for one run and dashboard covering both projects. These runs need a separate Elemental Delivery Git checkout and `tar` on your PATH. The runner snapshots the committed game from the sibling `GameDevJam` directory by default. Use `--project` for another checkout path and `--revision` to pin a commit. The fixtures were verified at `329b19ad159122ef080381a1cac1d145bf267963`. The source revision is recorded in the summary.

```powershell
npm run benchmark -- --verify --suite all --modes shell,elemental
npm run benchmark -- --suite elemental --category visual --modes gdli,elemental --visual-timeout 240
npm run benchmark -- --suite all --modes shell,gdli,elemental,computer-use,orebron --computer-use-bin 'C:\tools\computer-use.exe' --orebron-bin 'C:\tools\godot-mcp.exe' --timeout 120 --visual-timeout 240
```

Every requested reasoning level runs the same selected cases and modes. For a small effort comparison, use `--cases inventory-rejection --modes gdli --reasoning low,medium`. Effort support depends on the selected model. Run `codex debug models` to inspect the CLI model catalog. The runner stops early when the provider rejects model access or explicitly rejects the requested reasoning parameter. On a shared desktop the attempts run serially, and each added effort, mode, or repetition multiplies the number of agent runs. Use `--category one-line`, a case list, or `--retries 1` for quick iteration.

| Category | Cases |
| --- | --- |
| `one-line` | Diagonal movement, audio crossfade, and the tutorial keyboard assignment. |
| `visual` | Pause dialog resizing, tutorial hint placement at camera edges, and compact level selection. |

Use `--cases` to select individual tasks. Visual tasks require a windowed game and a before/after PNG pair. The replay helper sets the window size with F6/F7 and writes the captures with F8/F9. For OREBRON the runner can also extract matching-size images from screenshots on separate game launches. The runner checks that the images are readable, rendered, and distinct. A separate headless grader checks the actual game behavior at two documented sizes and one holdout. Review the images to assess visual quality and whether they show the intended state.

Use `--model` to select a Codex model and `--godot` if GDLI's Godot discovery needs an explicit executable. On Windows, provide the full path to a Godot `.exe` if the engine is only available through a command shim. Agents use the engine executable directly on Windows because its console launcher can fail to start inside the Codex sandbox. The runner also excludes the Unix `/tmp` entry from the unelevated Windows sandbox so Codex can patch files in its writable project. The `elemental` mode runs only on compatible Elemental Delivery cases in a combined suite.

| Mode | Agent tools and startup |
| --- | --- |
| `shell` | Shell, files, and ordinary Godot commands. |
| `gdli` | Shell, files, and the bundled GDLI CLI. The runner starts this game with `gdli launch --foreground`. |
| `elemental` | Same tools as `gdli`, plus the [Elemental plugin](elemental/addon/README.md). Available with the Elemental Delivery suite. |
| `computer-use` | Microsoft Hybrid Computer Use over MCP plus shell and file access. The runner opens a separate Godot editor. |
| `orebron` | Standalone OREBRON Godot MCP plus shell and file access. The MCP server can launch its own game. |

The shell, computer-use, and OREBRON modes start from tool-free fixtures. The runner checks fixture paths and scripts for GDLI context and flags explicit GDLI commands in their agent traces. The arena fixture strips the demo console, tutorial resources, and GDLI action names in every mode so that the task surface is identical.

Pass the executable paths when running the optional modes. Install or build the executables separately. If you store tools inside this checkout, use the Git-ignored `.gdli/benchmark-tools/` directory.

```powershell
npm run benchmark -- --modes gdli,computer-use --computer-use-bin 'C:\tools\computer-use.exe'
npm run benchmark -- --modes gdli,orebron --orebron-bin 'C:\tools\godot-mcp.exe'
```

The computer-use mode expects an active Windows desktop and an installed [Hybrid Computer Use runtime](https://github.com/microsoft/Hybrid-Computer-Use/blob/main/docs/MCP.md). Its server is preapproved for the noninteractive benchmark process. The OREBRON mode expects the [standalone Godot MCP executable](https://github.com/OREBRON/godot-mcp). Each is registered for that Codex process only.

The GDLI and OREBRON prompts point to local startup documentation and require the assigned tool for investigation or verification. Agents choose which commands to use. The Elemental prompt also links to the plugin startup documentation.

## Read the results

The runner writes `index.html` and `summary.json` under the Git-ignored `.gdli/benchmarks/run-*` and prints their location. With `--output`, choose a directory outside the checkout or another Git-ignored location. Open `index.html` directly in a browser. It uses local files and updates after each completed attempt. Refresh the page to see new results. To regenerate a dashboard for an existing summary, run `npm run benchmark -- --report '.gdli/benchmarks/run-EXAMPLE/summary.json'`.

The dashboard reports medians for all scored attempts and for passes. Agent time covers the Codex invocation through completion or timeout. The run-time breakdown includes fixture preflight, per-attempt setup, scored and unscored agent time, grading, and cleanup. Wall time also includes runner startup, report writes, and removal of disposable fixtures.

Token usage comes from Codex's provider usage fields when present. Cached input is part of input tokens, and reasoning tokens are part of output tokens. If usage is missing, the runner estimates visible prompt, tool text, and agent output at 1.33 tokens per whitespace-separated word. The estimate omits hidden instructions, hidden reasoning, image tokens, and repeated context. Provider and estimated counts are reported independently.

Each attempt keeps a Codex trace, repair patch, and available grader logs and screenshots. The summary includes shell batches, submitted top-level shell commands by executable, exact instrumented GDLI invocations by verb with timing and outcome, and MCP calls by tool. Shell command counts describe submitted shell text. Commands invoked inside scripts, loops, or nested shells may require reading the trace.

Review run files before sharing them. Traces can contain prompt and tool output, file paths, and project source. Screenshots and patches can include project content.

Disposable fixtures disable Godot's user-directory log files so a sandboxed relaunch can start without access to that directory. The runner and tools still capture process output.

Connection and agent timeouts, process errors, and grader infrastructure errors discard the run. This includes a stalled GDLI connection that the CLI recovered before sending the command. Each gets up to two fresh reruns by default. Use `--retries 0` to disable reruns. Discarded runs keep their original diagnostics and do not enter time, pass rate, or tool use totals. Exhausted reruns count as setup errors and return a nonzero exit code. Incorrect repairs and missing visual evidence are scored failures.

On Windows the runner puts each Codex attempt in a job that closes any Godot processes it started when the agent exits or hits its deadline. If Windows still locks a fixture, the runner retains that directory, reports the path, preserves the case results, and exits nonzero. The one-line cases call for a short verification because the grader tests the saved patch independently.

## Maintain the suite

- Add a task and its expected regression assertions in `cases.mjs`. Keep the injected regression separate from the agent-facing prompt.
- Put behavior assertions in the suite's `grade.gd` or Elemental Delivery's `visual_grade.gd`. Use `visual_support.gd` for repeatable live setup and evidence capture. Check that the original passes, the mutation fails the intended assertions, and the repair is graded from a tool-free copy.
- Run `npm run benchmark -- --verify --suite all --modes shell,elemental` before spending model calls. Then run one case at `low` to check the normal agent path and inspect its dashboard links.
- Update `metrics.mjs` when Codex trace events change and `report.mjs` when tables or dashboard fields change. Keep the run directory together when moving it so evidence and trace links still resolve.
