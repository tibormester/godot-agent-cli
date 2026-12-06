# Tracing and evidence review

Run these commands from your Godot project folder. See the [CLI quickstart](../README.md#review-gdli-usage) for a first burst and packet.

Metadata recording starts with your first gameplay command in a Godot project. You can inspect activity from a plain terminal.

```sh
gdli traces status
gdli inspect --editor --ui
gdli traces dashboard
```

Open the printed loopback URL in your browser. The server runs in that terminal until you press Ctrl+C. Each checkout has a stable default port for bookmarks. Use `--port 0` to choose a free port, or `--port N` to choose a specific one. The dashboard also works with Godot closed.

- **Overview** shows recent activity and recording health. Select **Failed calls** to find the affected bursts.
- **Evolution** on Overview shows whether automatic work is disabled, paused, waiting for quiet or evidence, reviewing a packet, defining acceptance checks, generating or checking a proposal, or monitoring a delivered change. Open **View progress** for the listener, next deadline, active job, finding queue, retry reasons and daily evaluator allowance. Status regions refresh every five seconds while visible; approval forms and trace filters stay in place. A failed refresh is marked as stale.
- **Evaluator allowances** on the Evolution page adjusts daily invocations, daily runtime, per-invocation runtime and operational failure limits, with an explicit **Unlimited** option for each. Saved changes apply to future launches. Unsaved settings stay in place during live status refreshes.
- **Sessions** groups bursts by harness and chat ID, including bursts separated by idle gaps or named playtests. Chat titles use local Codex history when available. Open a session to follow its bursts alongside public Codex requests, responses and updates. Adjacent messages collapse into conversation groups, and bursts expand into their existing command view. Without a chat ID, each burst stays a separate playtest. These dashboard sessions do not change `GDLI_SESSION` engine routing, burst IDs or frozen evidence membership.
- **Bursts** starts with the last 24 hours. Choose a date from the calendar and enter the hour and minute (your local time), or type a timestamp such as `Dec 04, 14:30`. Add a year for an older date. Loaded rows respond immediately, and after two seconds the dashboard retrieves matching bursts. **Include review activity** shows calls made during a GDLI review.
- Open a burst to see outcome and command totals, page its calls, or step chronologically through bursts. **Show transcript** loads matching excerpts and offers a raw transcript download when the archived session is available. Raw downloads include the contents of the Codex, Claude Code or Pi transcript file, or the selected session's OpenCode database records.
- Use **Advanced filters** in a burst to set inclusive duration bounds in milliseconds or select the Game and Editor target tags. Open **Core commands** or a project add-on to select multiple commands. Use **Search commands** to find a command by name or path, or use a branch’s chevron to show or hide its subcommands. Toggling a parent’s checkbox changes every command underneath it, including ones hidden by search or collapsed branches. The options combine with the outcome filter and apply after a short pause. Calls with an unknown duration are omitted when either duration bound is set.
- **Reviews** lists prepared packets and findings with their related Evolution status. Open a packet to see its evidence-review state and related findings; open a finding to see its current stage, retry or approval wait, attempt count and monitoring samples. Follow its citations back to the burst in the frozen packet. Evidence review being complete does not mean proposals or later verification are complete. Prepare packets and record findings with the commands below.
- **Documentation** includes the bundled guides and the command reference. The bottom chevron opens a project shell, where GDLI commands use the dashboard’s own session.

You can also read a summary in the terminal or export a standalone HTML file.

```sh
gdli traces report
gdli traces view
```

`view` prints the path of a standalone HTML report. Rows show the verb, target, execution time and outcome. With parameter capture enabled, rows also show the recorded arguments. Use `traces report --source all` if the development report is empty after a test run.

## Automatic improvements with Evolution

The dashboard ships with core GDLI and starts when you run `gdli traces dashboard`. Enable the bundled **GDLI Evolution** editor add-on to let agents investigate recurring blockers, propose and check project changes, and test their predictions against future commands. The editor or an ordinary development command starts a shared background listener. Automatic checks become eligible after one hour of development inactivity, including after the editor closes.

Use **Reviews** for the original findings and cited calls. Follow **Why deferred?**, **Why rejected?** or **Why merged?** to read the recorded Evolution decision note and its experiment evidence. Finding details also retain Evolution’s decision history after reopening, separately from the original trace revision history. A deferral stops automatic proposal work until explicitly reopened; its note explains the evaluator’s stated reason.

Use `node addons/gdli_evolution/cli.js status` for Evolution's prediction progress and alerts, or `node addons/gdli_evolution/cli.js history F-ID` for a finding's attempts. Replace `F-ID` with a real finding ID. Follow the [Evolution quick start](../../../gdli_evolution/README.md) for a walkthrough, or the [technical reference](../../../gdli_evolution/REFERENCE.md) for scheduling, storage and prediction contracts.

## Read and filter trace evidence

Live development reports and weekly trends omit calls marked with `GDLI_TRACE_REVIEW=1`. Use `--include-review` to inspect them alongside development calls. Explicit `--source all` includes every source. Frozen packet reports always use their saved membership.

With the bundled GDLI Evolution add-on enabled, a clean Git project can attach a full commit ID as `projectRevision`. The game and editor each snapshot the clean project when their GDLI server first starts. A traced engine request needs the same checkout revision at invocation and in the responding process. Dirty projects, mixed revisions, older servers and unavailable Git leave the field absent. Commands executed wholly in the CLI can use a clean project-local CLI revision. The live index and frozen packets retain the recorded revision.

Bursts, packets, patterns, findings and chats have stable three-word names. Copy a name from the report anywhere the corresponding ID is accepted. JSON keeps canonical IDs for scripts and citations. If a name matches two IDs, the CLI lists both so you can select one explicitly. Text and JSON summaries omit individual commands until you select a burst.

```sh
gdli traces report --thread current
gdli traces report --trends
gdli traces report --focus P-id --json
gdli traces show B-id,B-other --outcome error
gdli traces show B-id --rows 20 --offset 20
gdli traces view --only B-id --rows 50 --offset 50
gdli traces show B-id --context --full-commands
gdli traces report --expand B-id,B-other --collapse B-other
gdli traces report --exclude B-id
```

A burst groups calls from the same recorded shell invocation, then nearby activity in the same chat. A single test script can form one burst. Without a chat ID, new recordings group nearby calls in the same GDLI playtest across CLI processes. A successful new launch, a successful kill or a 15-minute idle gap separates playtests. Set `GDLI_SESSION` to a distinct name in each terminal for simultaneous playtests. The CLI report defaults to development traffic. Set `GDLI_TRACE_SOURCE=test` on the test runner so its children inherit the label, or use `experiment` for reproductions. Run review agents and their child processes with `GDLI_TRACE_REVIEW=1` so review calls stay out of routine review intake and the default dashboard view. The dashboard also recognizes the older `review` label.

## Harness support

Current supported shells expose the following identifiers to GDLI. Run `gdli traces status` inside the harness to see its detection, session fallback and evaluator executable availability. Auth and model availability are checked by the runner when you invoke it. In a nested shell, set `GDLI_HARNESS` to select the provider. Set it to `human` to group by playtest even inside an agent.

| Harness | Shell session identifier | Optional one-job evaluator in PowerShell |
| --- | --- | --- |
| Codex | `CODEX_THREAD_ID`, plus `CODEX_TOOL_CALL_ID` when available | `codex exec $job.prompt` |
| Claude Code | `CLAUDE_CODE_SESSION_ID` | `claude -p $job.prompt` |
| OpenCode | `OPENCODE_SESSION_ID` | `opencode run $job.prompt` |
| Pi | `PI_SESSION_ID` | `pi --print $job.prompt` |
| Human or missing ID | `GDLI_SESSION` or the default playtest | Read the prompt with `gdli traces next` |

### Capture tool calls and model settings

From the project root, load the integration for your current harness. These are bundled with the add-on. Use a current Node.js release with built-in SQLite for Codex settings and OpenCode's session reader. Gameplay and the report still work when a harness or its local history is unavailable.

| Harness | How to enable exact call links | Where the header values come from |
| --- | --- | --- |
| Codex | Use Codex normally. Its shell supplies the tool-call ID. | GDLI snapshots the active thread's model and reasoning effort from the local Codex state database when the command starts. A detached shell can outlive the turn that started it. |
| Claude Code | Start `claude --plugin-dir ./addons/godot_agent_cli/cli/harnesses/claude`. Run GDLI directly as `gdli …` or `node addons/godot_agent_cli/cli/bin/gdli.js …`. | The hook binds the native Bash or PowerShell call. The matched assistant message identifies the model. The hook and shell supply the effort. |
| OpenCode 2.x (`@opencode/cli`) | Add `"./addons/godot_agent_cli/cli/harnesses/opencode"` to the `plugins` array in the project's `opencode.jsonc` and restart OpenCode. | The integration carries the assistant message, tool ID, resolved model and variant through the shell. It records a reasoning level when the model or variant declares one. The local database can supply missing model information and excerpts. |
| Pi | Start `pi -e ./addons/godot_agent_cli/cli/harnesses/pi.mjs`. | Pi passes the model and reasoning level to its shell. The extension adds the exact tool-call ID. |

Ask the agent to run `gdli traces status --json` as a shell command. Check `data.harness.toolCallId` and `data.harness.agentMetadata`. Missing fields display as unknown. Older bursts stay readable, and human playtests have a GDLI session header. Settings are recorded even with parameter capture off. The ordinary report reads the local trace metadata without opening chats.

Claude Code's hook links the first direct GDLI invocation in a shell command. Indirect scripts, calls requesting an unsandboxed shell and auto-permission mode keep the session ID and any native effort value. Call and model fields can be unknown there. Pi's extension covers shell scripts and their children. A PowerShell script with a required leading directive keeps its original invocation and can lack a call link.

A burst header shows the starting harness, model and reasoning setting. When GDLI observes a different setting, the header counts the change and the expanded history shows it at the affected command. A 50-row page that starts midway through a later setting shows a continuation heading. Missing samples stay unknown. The report preserves provider-defined variant names.

To add a harness, register its session identifier and adapter in `cli/src/trace-harness.js`. Implement `capture(env, sessionId)` for lightweight settings and the native tool-call ID, and `readSession(sessionId, wanted, options)` for the explicit excerpt lookup. Test parallel calls, missing IDs and deleted transcripts. To add a gameplay command, follow the [plugin guide](PLUGINS.md).

## Explain the purpose of a burst

Enable `gdli traces parameters on` if you want to save intent text. Put `--intent "Check that the combat preview leaves AP unchanged"` on a launch or the first command for that question. Labels can contain up to 240 characters. Within the same source, an identified chat or named GDLI playtest can carry the label across calls. Change it when the goal changes. An untagged launch starts a fresh run, and `--intent=` clears the current label.

`gdli traces show B-id --context` matches native shell calls to their local conversation. Use `gdli traces view --only B-id --context` for a standalone HTML page. Excerpts come from public user and assistant messages around a matched call. The transcript summary prefers a preceding assistant update, followed by the user request or the shell result. Building the report requires no model call.

Expand the burst to read public updates alongside the commands. Codex can also supply a public reasoning summary. A reasoning level in the header is just a setting. Context lookup uses local session files for Codex, Claude Code and Pi, and the local OpenCode database. Claude Code and Pi can keep a transcript path under `~/.gdli/transcript-paths/` to find custom session locations. A deleted transcript or ambiguous call leaves context unavailable. Opening a dashboard session explicitly reads matching public Codex messages; browsing session summaries does not read message bodies. Neither ordinary capture nor the background listener copies conversations into the project. In expanded JSON, inline notes in `context.evidence` carry their source location, `anchorEventId` and `position` before or after the command.

To preserve a conclusion about how the agent used a result, cite its packet and bursts with `gdli traces record --file finding.json --context`. That finding keeps a copy of the linked excerpts alongside the claim. A reviewer can check or correct the interpretation after the original transcript is gone.

## Review an evidence packet

1. A runner can check `gdli traces due --json` after a sprint, commit, or scheduled wake-up. Read `data.ready`. The default triggers are 30 new bursts across three identified chats, 30 standalone bursts, or a recurring error across three chats. Override the thresholds with `--min-bursts` and `--min-threads`. Use `--feature LABEL` to check for fresh evidence after a feature delivery. An explicit `prepare` can start a smaller pilot.
2. Run `gdli traces prepare` to freeze new events and their burst membership. Repeating the command resumes the open packet. Use `gdli traces report --packet E-id` or `gdli traces show B-id --packet E-id` to revisit the same evidence after live logs rotate. The [investigation skill](../../skills/gdli-review-evidence/SKILL.md) covers isolated experiments and importing their evidence before removing a worktree.
3. Use `gdli traces record --file finding.json` to save a claim with its evidence. The input has `claim`, `packetId`, and one or more `burstIds`. A human can append a correction with `gdli traces correct F-id --note "reason"`. Open the full history with `gdli traces findings F-id` or regenerate `gdli traces view --packet E-id`. Finish examining a batch with `gdli traces finish E-id`, including when no change is justified.
4. Use the [reconciliation skill](../../skills/gdli-reconcile-improvements/SKILL.md) to record a decision with `disposition` set to `accept`, `reject`, `defer` or `merge`. An accepted candidate goes to the [independent review skill](../../skills/gdli-check-improvement/SKILL.md) for a `keep`, `simplify` or `reject` verdict. Both decision and guardrail records take the numeric `expectedRevision` returned by `traces next --json`. A manual reviewer takes the `revision` from `traces findings F-id --json` when starting the review. A new correction invalidates an outstanding assignment. A fresh job uses the new history. Older decisions recorded solely as notes retain their original checker routing. `gdli traces health --base REF` measures changes in code, instructions, tests, dependencies and the maintainer standards.

For headless runs, `gdli traces next --json` returns a single skill prompt when work is due. A human correction reopens reconciliation. A runner can execute the following PowerShell from the project on each wake-up. Choose a command from the harness table and configure one run at a time per project. Local review and HTML work without an evaluator. Findings and exports stay local until you choose to share them.

```powershell
$job = (gdli traces next --json | ConvertFrom-Json).data
if ($job.ready) {
  $previousReviewFlag = $env:GDLI_TRACE_REVIEW
  try {
    $env:GDLI_TRACE_REVIEW = '1'
    codex exec $job.prompt
  } finally {
    $env:GDLI_TRACE_REVIEW = $previousReviewFlag
  }
}
```

## Storage and scope

| Inside `.gdli/traces/` | What lives there |
| --- | --- |
| `events/` | Raw calls, partitioned by UTC day, source and hour. Each day's `metadata/` dictionary stores each observed combination of model, reasoning and variant once. Calls reference it by ID. A frozen packet stores only the starting settings and later transitions for each burst. |
| `intents/` | Small pointers that let a later command inherit an explicit purpose. The original event stores the label. |
| `reviews/packets/` | Explicitly prepared evidence snapshots. Each freezes its events and burst membership so a citation survives live retention. |
| `reviews/finished/` | One receipt per completed packet. |
| `reviews/findings/` | A claim followed by numbered revisions. A guardrail revision requires a structured `keep`, `simplify` or `reject` verdict. |
| `report.html` | A standalone export created by `traces view`. Regenerate it to update the selection. |

The live window covers 30 UTC dates. Capture prunes expired buckets when a new date begins. Packets, findings and exported HTML persist until you remove them. Automatic recording creates no reviews. To browse the latest packets use `gdli traces packets --limit 50 --offset 0`. Retain the cited packet if you want to revisit the original calls. A removed receipt can reopen a packet. Index files are disposable and are rebuilt from the surviving evidence.

A first report builds summary indexes for the selected source. Later reports can calculate totals from that metadata and open the argument files for the selected rows. Pass `--profile` to report, show or view to see file reads and elapsed time. If you edit existing raw event JSON in place, refresh the summaries with `gdli traces report --source all --reindex`. Normal capture updates the indexes automatically on the next read. The HTML view includes up to ten recent related findings. Page through the rest with `gdli traces findings --limit 10 --offset 10`.

## Privacy and capture health

Recording keeps the verb, timing, outcome, error code, target and grouping IDs by default. `gdli traces disable` and `enable` change the project preference. `GDLI_TRACE=1` or `0` overrides that setting for a process. Trace-management commands are excluded from capture.

`gdli traces parameters on` opts this project into saving arguments, including paths, inline scripts and intent text. `gdli traces parameters off` stops future value capture. Credential flags such as `--token` and `--password` are masked even when values are enabled. Secrets supplied in other arguments can still be recorded. The failure log follows the same value preference and saves an error code. Free-form runtime error messages appear in the terminal. Godot's separate launch log contains the engine and game's own output.

To enable value capture for fresh checkouts of a project, set `"captureParameters": true` in its installed `addons/godot_agent_cli/config.json`. The installer preserves this file on upgrade. An explicit local `gdli traces parameters off` or `on` takes precedence over the project default.

Enabling value capture and running `traces status` checks whether Git ignores the entire `.gdli/` tree, whether it already tracks anything there, and whether `.gdli/.gdignore` exists for Godot. GDLI leaves those rules to the project owner. Changing the setting affects future calls. Older logs, frozen packets, saved findings and HTML can contain values already collected. A deliberate `--context` export can include transcript text. Choose a private destination for custom `--out` paths.

Gameplay continues when recording fails. Capture retries on the next command. `gdli traces status` probes the current capture directory and lists saved recording errors. An explicit launch or kill prints a short reminder to stderr while an issue is pending. Resolve the reported issue, then acknowledge it with `gdli traces status --clear-errors`. Diagnostics normally live in `.gdli/trace-errors/`. If that path cannot be written, the recorder tries a project-specific directory under `~/.gdli/trace-errors/`.
