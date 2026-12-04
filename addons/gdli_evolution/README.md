# GDLI Evolution

This optional editor add-on uses GDLI findings to patch the Git project where it is installed. It can change a game's command add-on, that project's copy of GDLI, or its own implementation. Delivery fast-forwards the project branch locally. Publishing the repository or distributing a game build remains part of the project's release process.

## Install and run

One GDLI download contains both `addons/godot_agent_cli` and `addons/gdli_evolution`. Extract the GDLI ZIP at the game project root, or install the core npm tarball and run `gdli install .`. Both routes leave Evolution disabled on a fresh installation and preserve existing project settings on upgrade. Commit both add-ons and the project's chosen settings to the game repository. In a GDLI source checkout, `npm run package` builds both distribution formats.

Enable **Godot Agent CLI** for gameplay and editor commands. Enable **GDLI Evolution** separately in **Project Settings → Plugins** to turn on automatic reviews and trace revision attribution. Restart an already-running game or editor to pin its revision for verification. Evolution uses Git, Node.js 18 or newer, and an evaluator. By default it starts `codex exec` with the local Codex sign-in. Set `GDLI_EVOLUTION_NODE` to an absolute Node executable if Godot has a different PATH from your terminal.

While an enabled editor is open, each ordinary development command resets a one-shot deadline when it starts and when it finishes. After **one hour of quiet**, the worker checks pending predictions and normal GDLI review thresholds. It continues through ready stages while the project stays idle. If new activity arrives during a stage, the stage may finish and the next automatic check waits for the new deadline. Review, experiment and test calls leave the deadline unchanged. On editor restart the listener reads the latest ordinary activity and its saved progress. An overdue check can start immediately. Ordinary headless imports skip the listener. Set `GDLI_EVOLUTION_HEADLESS=1` to opt a persistent headless editor into automatic reviews.

`gdli-evolve status` shows the latest ordinary activity, the next eligible check time and any retry deadline. Once caught up, the listener waits for filesystem notifications and disarms its timer. A worker waiting for a clean checkout or an attached branch retries after 1, 2, 4, 8, 16 and then 30 minutes while the project stays quiet. Evaluator jobs can report their own retry deadline. Multiple enabled editors share the same project cursor.

```sh
node addons/gdli_evolution/cli.js tick
node addons/gdli_evolution/cli.js status
node addons/gdli_evolution/cli.js status F-ID
node addons/gdli_evolution/cli.js history F-ID
```

All commands return JSON. `--project DIR` selects an installed game explicitly. A manual `tick` checks now and runs at most one evaluator stage. Disabling Evolution in Godot stops automatic reviews.

## How a finding evolves

1. GDLI's development intake becomes due at the normal burst or recurring-error threshold. The investigator inspects the frozen packet, records claims with burst citations and finishes it. A finished, manually prepared development packet with a finding is eligible too.
2. For an open finding, the worker creates a detached worktree at the current project commit. A proposer compares the baseline and a change, runs a focused test, and returns a prediction. Reject, defer and merge are available decisions. A merge cites the surviving finding.
3. The host pins the candidate commit and prediction before requesting an independent checker in a fresh worktree. The checker gets the diff revisions, the original finding and prior attempts. A keep verdict permits automatic delivery of that exact commit. Uncommitted project changes delay delivery. If the branch advances independently, the worker asks for a fresh candidate against the new base. Experiment traces from the candidate and checker are frozen before their worktrees are released.
4. A delivered attempt waits for comparable development use. Sufficient evidence automatically verifies the prediction. A miss reopens the same finding. The next proposer sees the previous measurement and can revise its patch and prediction. Success keeps the finding under observation. A later failed window reopens it and starts a new attempt budget.
5. The default budget is three proposed candidates per cycle. An unsuccessful check or verification at the limit escalates the finding. The editor surfaces the finding ID and the CLI exposes its complete history. After addressing the cause, use `reopen F-ID --revision N --note "reason"`. A correction to the original claim through `gdli traces correct` also reaches the lifecycle and invalidates stale work.

## Writing a prediction

The proposer fixes the prediction before delivery. Choose a JavaScript check, a plain-language rubric, or both. For example, a finding might predict that after a change a caller can use an inspection result to select a target.

```json
{
  "verbs": ["inspect", "select"],
  "target": "game",
  "minSamples": 4,
  "maxEvents": 32,
  "script": "const picks = events.filter(e => e.verb === 'select'); return picks.length ? {outcome:'pass', rationale:'A selection was attempted.', eventIds:picks.map(e => e.id)} : {outcome:'insufficient', rationale:'Waiting for a selection.'};",
  "rubric": "Within the same session, did a successful selection follow inspection without a failed selection or another lookup? Cite the sequence. If the ordering or target is ambiguous, return insufficient."
}
```

- **Script only.** Write the body of a synchronous JavaScript function. It receives chronological `events` and the stored `baseline`. It returns `outcome` (`pass`, `fail`, or `insufficient`), a `rationale`, and supporting `eventIds`. A pass or fail requires at least one ID from the current window. The bundled QuickJS WebAssembly interpreter runs in a separate process with JSON inputs, a 64 MiB guest heap and a half-second execution budget. Scripts can group, join and filter trace rows. They have no host filesystem, process or network APIs.
- **Rubric only.** Supply the question you want an independent agent to answer. Once enough eligible calls arrive, the judge gets the fixed rubric, baseline and frozen events. The default Codex judge runs read-only from an empty temporary directory with a JSON output schema. It must explain its verdict and cite observed IDs. A project runner can implement the same contract.
- **Script and rubric.** A static pass sends that result and the window to the judge. A static fail records a miss directly. Return `insufficient` when the trigger has yet to occur. An insufficient verdict at either stage keeps the attempt open. A new evaluation requires another `minSamples` eligible calls, and may retain earlier context up to `maxEvents`. Reopening the editor does not judge identical evidence twice.

`verbs` and `target` are optional. Omitting `verbs` makes cross-command patterns available across the project. Flexible rules default to `minSamples: 1` and `maxEvents: 128` or the minimum sample count, whichever is larger, up to 512. The minimum is a readiness threshold. If 80 matching calls arrive before the idle check with these defaults, one judgment sees all 80. Larger backlogs form successive windows. Inputs include recorded outcomes, error codes, timing, revision and session identifiers. A rule can request `includeCommands: true` to use command text and intent when GDLI parameter capture recorded them. A judge can return `insufficient` when the logs lack evidence for a gameplay outcome.

Existing rate predictions are also supported.

```json
{"verb":"inspect","target":"game","metric":"errorRate","maxRate":0.1,"minSamples":20}
```

This rule checks every 20 distinct eligible calls. Two errors out of 20 satisfy it. Three reopen the finding. A period with no eligible calls consumes no attempts. Each new window uses fresh calls and adds its result to the history. Thresholds belong to the prediction and can differ between commands.

Every prediction uses completed ordinary development calls matching its filters. Each event must start at or after landing and carry the landed SHA or a descendant. For live commands the running Godot process pins its project revision at startup. Its revision and the clean checkout at command time must agree. Uncommitted work, an older running engine, a missing revision, review traffic, and incomplete calls can leave a prediction waiting. The CLI exposes its progress. Journaled observations survive live trace rotation. An inactive worker can only recover raw events still present in GDLI's 30-day live window.

`errorRate` counts failed calls divided by eligible calls. `retryRate` counts an observed repeat after a failed matching call in the same caller, session, target and project revision, within 60 seconds and without overlapping the preceding call. This is a command-level proxy for friction. It does not establish whether the player accomplished a gameplay objective. Legacy events with an unknown revision can appear in a labeled historical baseline. Verification requires a known revision.

## Storage and recovery

| Location | Contents |
| --- | --- |
| `.gdli/traces/reviews/` | The original evidence packets, cited bursts, finding and maintainer corrections. Imported experiment packets are readable with `gdli traces report --packet E-ID`. |
| `.gdli/evolution/findings/F-ID/00000000.json` and subsequent numbered files | An append-only journal. It records attempts, base/candidate/landed Git SHAs, predictions, baseline denominators, verdicts, evidence and verification windows. Each event ID counts once per attempt. Historical measurements survive live trace rotation. |
| `.gdli/evolution/jobs/` and `worktrees/` | Stage responses and isolated working copies. A restarted stage can resume a completed response. Candidate commits remain addressable under local Git refs named `refs/gdli-evolution/…`. |
| `.gdli/evolution/alerts.json` and `last-run.json` | Escalated findings and the latest worker outcome or evaluator error. |
| `.gdli/evolution/activity.json` and `cadence.json` | One ordinary command ID, phase and timestamp signal the last activity. The cursor records active or completed activity, the worker's claim and any retry deadline. The editor watches these files and recovers recent traces once at startup. |

The checker submits the finding revision it reviewed. A correction and a landing share a short lock so a stale checker has to start over. A landing intent is written before Git fast-forwards the branch. If the worker exits between Git delivery and the receipt, the next read checks ancestry on the recorded branch and recovers the landing. Keep the project's `.gdli/` directory across restarts to retain its evidence and attempt history.

## Runner configuration

Optional settings live in `.gdli/evolution/config.json`. Unspecified intake settings inherit GDLI's defaults of 30 standalone bursts, 30 attributed bursts across three chats, or the same error across three chats.

```json
{
  "maxAttempts": 3,
  "minBursts": 30,
  "minThreads": 3,
  "runner": {"command":"node","args":["/absolute/path/to/project-evaluator.js"]}
}
```

A custom executable receives one JSON job on stdin and writes one JSON result to stdout. Use absolute paths in the runner configuration because each stage has its own working directory. The investigator returns cited findings, the proposer edits its isolated checkout, and the checker reviews the candidate. A `judge` job receives the fixed rubric, frozen events, baseline and any static result. It runs in an empty temporary directory and returns `{"outcome":"pass","rationale":"…","eventIds":["…"]}`, or the corresponding fail or insufficient result. The host validates citations before recording the verdict. Child GDLI processes inherit experiment and review labels. A missing executable or invalid response backs off for 2, 4, 8, 16 and then 30 minutes between retries. Operational retries leave the current candidate budget intact.
