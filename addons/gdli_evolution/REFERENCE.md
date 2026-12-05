# Evolution technical reference

For setup, the log dashboard and a first walkthrough, see the [Evolution quick start](README.md).

## Scheduling and delivery

The installer preserves existing project settings on upgrade. Both add-ons ship at matching revisions in the npm package and Godot Asset Library ZIP. Run `npm run package` in a GDLI source checkout to build both formats.

An enabled editor or an ordinary recorded development command starts one shared background listener per project. It survives editor shutdown. Each ordinary development command resets a one-shot deadline when it starts and when it finishes. After **one hour of quiet**, the worker checks pending predictions and normal GDLI review thresholds. It continues through ready stages while the project stays idle. If new activity arrives during a stage, the stage may finish and the next automatic check waits for the new deadline. Review, experiment and test calls leave the deadline unchanged and do not start a listener. On listener restart it reads the latest ordinary activity and its saved progress. An overdue check can start immediately. Ordinary headless imports skip editor startup of the listener. Set `GDLI_EVOLUTION_HEADLESS=1` to opt a headless editor into automatic reviews.

`gdli-evolve status` shows listener ownership, the latest ordinary activity, the next eligible check time and any retry deadline. Once caught up, the listener waits for filesystem notifications and disarms its timer. A worker waiting for a clean checkout or an attached branch retries after 1, 2, 4, 8, 16 and then 30 minutes while the project stays quiet. Evaluator jobs can report their own retry deadline. Multiple enabled editors and CLI processes share the same project listener and cursor.

```sh
node addons/gdli_evolution/cli.js tick
node addons/gdli_evolution/cli.js status
node addons/gdli_evolution/cli.js status F-ID
node addons/gdli_evolution/cli.js history F-ID
```

All commands return JSON. `--project DIR` selects an installed game explicitly. A manual `tick` checks now and runs at most one evaluator stage. `stop` persists a delivery pause, revokes the running generation and shuts down the listener; `resume` permits fresh work and starts a listener when the project has Evolution enabled. Closing an editor leaves shared work running. Disabling the add-on stops automatic work; explicit `stop` acknowledges cancellation only after the evaluator and listener shut down. Restarting the editor or recording commands does not clear an explicit pause.

Use `gdli-evolve start` to start the listener explicitly. Like `resume`, it clears an explicit pause when Evolution is enabled. No listener starts when the project add-on is disabled. Listener startup errors are written to `.gdli/evolution/listener.log`; worker outcomes remain available through `status` and the editor's warnings.

## How a finding evolves

1. GDLI's development intake becomes due at the normal burst or recurring-error threshold. The investigator inspects the frozen packet, records claims with burst citations and finishes it. A finished, manually prepared development packet with a finding is eligible too.
2. A read-only acceptance stage freezes a comparison before the proposer edits files. Its objective and checks stay fixed throughout the finding's cycle. The proposer edits a detached worktree, compares baseline and candidate, and returns a patch and a separate live-use prediction. Reject, defer and merge remain available decisions.
3. The host pins the candidate and asks an independent checker to compare it with a separate baseline worktree. Source changes or unexpected untracked/ignored inputs in either comparison invalidate a keep verdict. Generated `.gdli/` and `.godot/` outputs are permitted. Experiment parameters are captured only in these isolated comparison worktrees; both sets of evidence are frozen before release.
4. The host classifies the real diff. An in-scope candidate with a grounded trusted comparison may land automatically. Every other checked candidate waits as `awaiting-approval`, with an exact diff in the dashboard. A mixed candidate is reviewed as a whole. Human approval binds its finding revision, base/candidate commits, policy hash, acceptance hash and evaluation hash. Uncommitted work delays delivery. Advancement of the same branch triggers approval-time integration and verification against its new head.
5. A delivered attempt waits for comparable ordinary development use. Rate predictions report `target-met` and a separate comparison with the observed baseline; they do not claim causality. One failed window is `suspected-regression`. By default, a second failed window at least 60 seconds later confirms it and can reopen the finding within the existing budget. Success does not refresh that budget. A later descendant revision marks the measurement `drifted`; explicitly reopen to establish a new comparison. Insufficient evidence keeps waiting.
6. Defaults allow three candidates per cycle and nine total candidates per finding. Exhaustion escalates the finding. An explicit `reopen F-ID --revision N --note "reason"` starts a new criteria cycle and can extend an exhausted total allowance by one cycle. Maintainer corrections through `gdli traces correct` invalidate stale work without silently weakening the frozen criteria. Failed predictions retain their delivered changes and history; they do not reset or blindly revert the development branch.

## Delivery scope and approval

Default automatic paths cover `addons/*/gdli_module.gd` and its UID, GDLI's command modules/core, ordinary CLI code, docs and skills. Host-protected exclusions take precedence: Evolution code, trusted recorder/review/checker support, the dashboard approval surface, maintainer standards, agent/repository execution configuration, dependency manifests and lockfiles, symlinks and submodules require review. Other project files require review unless the maintainer adds them to `delivery.automaticPaths`.

```sh
gdli-evolve approve F-ID --revision N --candidate FULL_SHA --note "What I reviewed"
gdli-evolve reject F-ID --revision N --candidate FULL_SHA --note "Why this should not land"
gdli-evolve retry F-ID --revision N --note "Repaired the local runner"
gdli-evolve retry E-PACKET-ID --note "Repaired the investigator"
gdli-evolve stop
gdli-evolve resume
```

`gdli status` warns about waiting proposals. The dashboard's **Evolution** page provides approval/rejection controls, local exact diffs and every delivered attempt. Recognized Git hosting remotes provide commit links; local commits also include a `git show` command. Approval does not push a commit. A changed policy, different branch, replacement candidate or evaluation requires re-review.

Pending proposals remain pinned when the branch advances. On approval, the host prepares a normal three-way Git merge in an isolated checkout and rejects conflicts or any expansion of the reviewed file/mode scope. It never asks an agent to rewrite the approved patch. A `reconcile` evaluator then inspects the integrated diff and runs the frozen paired comparisons using the new baseline and merged candidate. Delivery requires `keep`, a complete valid acceptance evaluation bound to both exact revisions, and unchanged source in both comparison worktrees. Human-approved delivery accepts completed process/assertion receipts with `evidenceIds:[]` when no GDLI trace events exist. Any supplied citations must identify completed review calls from the tested revisions; empty citations never qualify a comparison for automatic delivery. The host rechecks the branch, policy, generation and clean checkout before recording approval and fast-forwarding. Further branch advancement during verification repeats the comparison against the new head.

The `reconciled-proposal` journal entry retains the original candidate, attempt and user note; the new attempt keeps its fresh evaluation and exact approval binding. Original diff links remain valid. Integration variants do not consume a new candidate attempt allowance. A blocked integration records `reconciliation-blocked` on the original proposal and leaves the project unchanged. Verification consumes normal evaluator allowances and can be cancelled through Stop.

Dashboard decisions are persisted under `.gdli/evolution/delivery-requests/` before HTTP 202 acknowledgement. Each receipt pins the finding revision, candidate, user note and cancellation generation. A detached runner serializes them independently of browser navigation or dashboard lifetime. Duplicate submissions reuse pending or completed receipts. Dashboard startup recovers queued/interrupted requests; it never transfers a saved decision to a changed proposal. Already landed approvals are recognized without repeating delivery. Failures remain visible and do not discard later decisions. Stop invalidates queued requests as well as running work; Resume does not restore an old generation's authorization. Status GETs only read public receipt fields and never start a runner.

Scope enforcement controls delivery. It is not a sandbox for running generated code. Agent execution still uses the configured runner's access, credentials and network policy. Controller changes can be proposed but cannot automatically replace the installed authority.

## Frozen acceptance comparisons

The read-only `acceptance` stage returns an objective and named checks. `trusted-replay` checks use mechanical exit-code or GDLI JSON assertions; `custom` checks can describe a rubric and remain proposals for human delivery review. Each check records its command tool/arguments, timeout, baseline expectation and candidate expectation. A trusted reproduced fix requires at least one failing baseline check and passing candidate checks.

The checker supplies paired receipts bound to the acceptance hash and both Git revisions. The host computes mechanical outcomes from the receipts and validates them against the frozen expectations. Automatic delivery additionally requires independently recorded, matching GDLI experiment observations for both revisions. Currently complete JSON result values and non-GDLI process outputs cannot be authenticated from ordinary trace metadata; those comparisons remain checker-reported evidence requiring human approval. Completed checks without GDLI events use an empty evidence citation array, an actual exit code, `timedOut:false`, and a rationale describing the observed assertions/output. These receipts can support human-approved delivery, including approval-time integration, but cannot ground automatic delivery. Missing executions, timeouts, mismatched revisions and failed frozen expectations still block verification. A custom script returning pass is never sufficient by itself to authorize delivery.

These checks establish the recorded comparison, not a general proof of correctness. Unknown or missing evidence is visible as a review reason rather than silently treated as success.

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

This rule checks every 20 distinct eligible calls. Two errors out of 20 meet the target. Three flag a suspected regression; confirmation requires a later failing window after the configured cooldown. A period with no eligible calls consumes no attempts. Each window uses fresh calls and adds its result to history. Thresholds belong to the monitoring prediction, not to the pre-delivery acceptance criteria.

Every prediction uses completed ordinary development calls matching its filters. Each event must start at or after landing and carry the exact landed SHA. Comparable activity from a descendant commit stops attribution with `drifted`, instead of assigning that later change's effects to the original candidate. For live commands the running Godot process pins its project revision at startup. Its revision and the clean checkout at command time must agree. Uncommitted work, an older running engine, a missing revision, review traffic and incomplete calls can leave a prediction waiting. Journaled observations survive trace rotation. An inactive worker can recover only raw events still in GDLI's 30-day live window.

`errorRate` counts failed calls divided by eligible calls. `retryRate` counts an observed repeat after a failed matching call in the same caller, session, target and project revision, within 60 seconds and without overlapping the preceding call. This is a command-level proxy for friction. It does not establish whether the player accomplished a gameplay objective. Legacy events with an unknown revision can appear in a labeled historical baseline. Verification requires a known revision.

## Storage and recovery

| Location | Contents |
| --- | --- |
| `.gdli/traces/reviews/` | The original evidence packets, cited bursts, finding and maintainer corrections. Imported experiment packets are readable with `gdli traces report --packet E-ID`. |
| `.gdli/evolution/findings/F-ID/00000000.json` and subsequent numbered files | An append-only journal. It records attempts, base/candidate/landed Git SHAs, predictions, baseline denominators, verdicts, evidence and verification windows. Each event ID counts once per attempt. Historical measurements survive live trace rotation. |
| `.gdli/evolution/jobs/` and `worktrees/` | Stage responses and isolated working copies. A restarted stage can resume a completed response. Candidate commits remain addressable under local Git refs named `refs/gdli-evolution/…`. |
| `.gdli/evolution/acceptance/` | Immutable, versioned-per-cycle acceptance contracts with content hashes. |
| `.gdli/evolution/delivery-requests/` | Durable dashboard decisions, FIFO ordering and runner ownership. Public status omits review notes; original notes remain in local receipts and finding approval history. |
| `.gdli/evolution/control.json` and `running/` | Delivery pause, cancellation generation and owned evaluator execution receipts. Cached responses from a revoked generation cannot be reused. |
| `.gdli/evolution/usage.json` | UTC-day evaluator invocations and reserved/used runtime, including failed evaluations. |
| `.gdli/evolution/alerts.json` and `last-run.json` | Escalated findings and the latest worker outcome or evaluator error. |
| `.gdli/evolution/activity.json` and `cadence.json` | One ordinary command ID, phase and timestamp signal the last activity. The cursor records active or completed activity, the worker's claim and any retry deadline. The shared listener watches these files and recovers recent traces once at startup. |
| `.gdli/evolution/listener.json` and `listener.log` | Machine-local listener ownership and diagnostics. Ownership uses a private startup token; stop requests do not signal a PID taken from project files. These files are runtime state, not portable evidence. |

The checker submits the finding revision it reviewed. A correction and a landing share a short lock so a stale checker has to start over. A landing intent is written before Git fast-forwards the branch. If the worker exits between Git delivery and the receipt, the next read checks ancestry on the recorded branch and recovers the landing. Keep the project's `.gdli/` directory across restarts to retain its evidence and attempt history.

Candidate staging enumerates eligible project files before adding them, excluding `.gdli` and `.godot` output even when those directories exist or are not ignored. An operational staging failure retains the completed evaluator response for retry. During independent checking, normal Godot .NET assemblies and recognized C# project build outputs do not count as source repairs. A comparison that generates these outputs still requires human delivery approval; unexpected helpers or changes to tracked source continue to invalidate the check.

The dashboard reads execution receipts without deleting stale ones or invoking lifecycle recovery. New receipts include the stage, job ID, finding ID and source packet ID, so active work can link to its evidence. Older receipts can still show the stage but may lack a per-finding link. Exited or revoked executions are not presented as running. Overview, Evolution and related packet/finding status regions refresh every five seconds while visible; these reads never start workers or approve changes.

## Runner configuration

Optional settings live in `.gdli/evolution/config.json`. Unspecified intake settings inherit GDLI's defaults of 30 standalone bursts, 30 attributed bursts across three chats, or the same error across three chats.

```json
{
  "maxAttempts": 3,
  "maxTotalAttempts": 9,
  "minBursts": 30,
  "minThreads": 3,
  "delivery": {"mode":"scoped"},
  "monitoring": {"confirmFailures":2,"confirmationCooldownMs":60000},
  "execution": {"sandbox":"workspace-write"},
  "limits": {"maxJobsPerDay":24,"maxRuntimeMsPerDay":3600000,"evaluatorTimeoutMs":600000,"maxOperationalFailures":3},
  "runner": {"command":"node","args":["/absolute/path/to/project-evaluator.js"]}
}
```

A custom executable receives one JSON job on stdin and writes one JSON result to stdout. Use absolute executable paths because stages have different working directories. The investigator returns cited findings, the acceptance stage fixes criteria, the proposer edits its isolated checkout, and the checker returns its verdict plus paired evaluation receipts. Custom runners are trusted executables; GDLI does not sandbox them.

Omit `execution` for the default stage-specific Codex access: investigation and acceptance are read-only, proposal and checker stages use workspace-write. An explicit `execution.sandbox` may be `read-only`, `workspace-write` or `danger-full-access` and applies to non-judge stages. Full access uses `--dangerously-bypass-approvals-and-sandbox`; select it only for projects whose evaluator is trusted with host access. Godot validation can require loopback sockets and writes to user-data directories outside the checkout. Merely enabling sandbox networking does not grant those file writes. Restricted invocations explicitly use `approval_policy="never"` so unattended runs cannot wait on a permission prompt. The evidence-only judge remains read-only regardless of the project override. Custom runners continue to own their access policy. Execution access is included in the default runner’s response-cache identity.

### Evaluator selection

`evaluators.defaults` sets `harness`, `model` and `reasoning` across stages; `evaluators.stages` overrides `investigate`, `acceptance`, `propose`, `check`, `reconcile` or `judge`. Omitted model/reasoning fields inherit the all-stage selection or built-in stage recommendation. Explicit `null` uses the harness default. A per-stage switch to a different harness drops model/reasoning inherited from the all-stage harness. Only Codex has built-in model recommendations; other harnesses use their native defaults until configured.

```json
{"evaluators":{"defaults":{"harness":"codex"},"stages":{"judge":{"harness":"claude","model":"sonnet","reasoning":"low"},"propose":{"model":"gpt-6.2-astra","reasoning":"high"}}}}
```

Codex receives `--model` and `-c model_reasoning_effort=...`; Claude Code receives `--model` and `--effort`; Pi receives `--model` and `--thinking`. OpenCode 1.x uses `--variant`, while 2.x uses `provider/model#variant` and a private `--standalone` server so cancellation does not affect a shared service. Set an explicit `provider/model` when selecting an OpenCode variant. All adapters use fresh noninteractive runs, bounded output, shared budgets and cancellation, and extract only final JSON responses. Existing `runner.command` / `runner.args` remains a trusted custom protocol and takes precedence over built-in harness settings.

Claude workspace execution requires version 2.1.285+ on macOS/Linux/WSL2. Its shell sandbox enables `failIfUnavailable`, disables unsandboxed retries and excluded commands, and permits writes only to the supplied working directories and the CLI's normal temporary directory. User/project settings, hooks, MCP servers, skills, direct file-write tools and other unsandboxed tools are excluded from this path. OpenCode and Pi reject `workspace-write` rather than treating permission prompts as OS isolation; their read-only adapters expose file inspection tools, and full access must be explicit. Claude judges disable tools, MCP and hooks; Pi judges disable tools and extensions; OpenCode judges deny all tools, with 2.x additionally applying hard tool/plugin/MCP/skill policies. Codex retains its existing read-only judge invocation.

Each invocation records `invocation.json` and an individual `runs/UUID.json` under its job directory, including harness, requested model/reasoning, access, status and timestamps. Supported protocols also record observed model IDs. Preserved experiment packets copy the receipt so historical settings remain visible even after configuration changes. Old packets show missing metadata rather than borrowing today's settings. Cache identity includes the resolved selection, executable, checked protocol version, access, generation and a fingerprint of inherited harness config files. Settings saves use a shared configuration revision and control lock, preserve allowances/delivery settings and reject stale saves. Status reads never launch an evaluator.

A `judge` receives only its fixed rubric, frozen events, baseline and optional static result, runs from an empty temporary directory, and returns `{"outcome":"pass","rationale":"…","eventIds":["…"]}`, fail or insufficient. The host validates citations. Child GDLI processes inherit experiment/review labels.

Missing executables and invalid responses back off before retrying. Three consecutive operational failures block that job by default. After repairing the cause, `retry F-ID --revision N --note TEXT` records the operator's action and clears that finding's operational blockers; `retry E-PACKET-ID --note TEXT` recovers an unfinished investigator packet. Neither resets acceptance, candidate allowances or daily usage.

Evaluator invocations, including failures, consume the daily job allowance. Every `limits` field accepts a positive integer or `null` for unlimited. The dashboard’s **Evaluator allowances** form edits these four values without replacing other project settings; stale saves require a reload. Usage receipts are retained when allowances change. These are invocation/runtime limits, not currency limits. A finite evaluator timeout cannot exceed twenty minutes; `null` removes the invocation timeout. A finite daily runtime allowance still bounds that invocation to its remaining daily allowance. `maxOperationalFailures:null` keeps operational retries enabled with their normal backoff; it does not reopen deferred findings or expand candidate attempt limits.

When a timeout or daily runtime ceiling is finite, runtime is reserved before launch and unused runtime is refunded when it finishes, so a crashed worker cannot erase its reservation. When both runtime limits are unlimited, runtime is measured on completion without reserving infinite time. Allowances are assigned to the invocation’s UTC start day and reset at midnight. Cancellation revokes delivery permission through a short fence shared with landing, then terminates the active evaluator process tree before acknowledging success, including for an unlimited invocation. Scheduled subprocesses carry their original generation so delayed startup cannot regain revoked authority. A completed Git delivery is recovered from its journal if needed.
