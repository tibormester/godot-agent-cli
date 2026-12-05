# GDLI Evolution

GDLI records command activity as you develop your game. Its local dashboard lets you see what agents tried, where commands failed, and which steps took repeated attempts. Evolution uses that evidence to prompt agents to remove blockers by autonomously improving the project. It then watches later use to check whether each change helped.

Evolution comes bundled with GDLI and starts disabled. Once enabled, it investigates findings, freezes acceptance criteria, proposes patches in isolated worktrees, and asks another agent to check them. Changes within the automatic scope can land on the local project branch when their acceptance comparison is grounded in recorded evidence. Other candidates are retained as proposals for your approval.

## Quick start

You need a Godot 4 project, Git, Node.js 18 or later, and the Codex CLI installed and signed in. Run these commands in the folder containing `project.godot`.

```sh
npm install --global godot-agent-cli
gdli install .
```

1. In Godot, open **Project → Project Settings → Plugins** and enable **Godot Agent CLI** and **GDLI Evolution**. Both add-ons are included in the same download, including the Godot Asset Library ZIP.
2. Commit the installed add-ons and settings on your project branch. Evolution needs a clean Git checkout to deliver changes and attribute later commands to them.
3. Use GDLI normally. Opening the enabled editor or recording an ordinary development command starts the project's shared background listener. It keeps waiting for eligible work after the editor closes. Evolution uses your local Codex sign-in to run its agents. Restart an already-running game after enabling Evolution so its commands carry the project revision.

To see command activity in your browser, run the following from the project folder.

```sh
gdli traces dashboard
```

Open the local URL it prints. This starts a small local web server in the terminal. Leave it running while browsing and press Ctrl+C to stop it. The dashboard can read saved logs with Godot closed. Evolution's background listener runs independently of the dashboard and editor.

## Try a development review

With a saved scene open in the editor, inspect it and open the dashboard.

```sh
gdli inspect --editor --depth 1
gdli traces dashboard
```

In **Sessions**, follow an agent chat across its bursts and locally available public Codex messages. In **Bursts**, open the recent activity to see the inspection's outcome, duration and related calls. A burst groups related commands into one development episode. Use **Failed calls** on **Overview** to find episodes where an agent hit a blocker. **Reviews** shows saved evidence packets and findings, with links back to the calls supporting each claim. **Documentation** contains the command reference and a shell for trying commands.

For example, an agent might repeatedly fail to select a target after inspecting it. Evolution can investigate that pattern, fix the acceptance criteria before patching, propose a clearer inspection result, and have another agent compare baseline and candidate. A checked candidate lands automatically only when both its scope and acceptance evidence permit it.

Each delivered change includes a prediction to monitor in later use. No relevant activity means waiting for evidence. A failed window first becomes a suspected regression; confirmation requires another failed window after the confirmation cooldown. A metric target being met is labeled separately from evidence of improvement over baseline. Relevant use from a later project revision marks the measurement as drifted and requires explicit rebaselining. The default attempt budget is three candidates per cycle, with a finite total budget across cycles.

Checks start after **one hour without ordinary development commands**, while the background listener is running. New activity resets that deadline. At that point Evolution checks whether there is enough evidence for an investigation or prediction test. You can inspect its listener and worker progress in a second terminal.

```sh
node addons/gdli_evolution/cli.js status
```

Use a finding ID from that output to inspect its current state and full attempt history.

The dashboard's **Overview** also shows the current stage and next eligible check. Open **Evolution → Current progress** for active work, queued findings, retry reasons and evaluator usage. Packet and finding pages show their related review, proposal and monitoring status. These regions refresh every five seconds while the page is visible. Reading progress does not start jobs or change finding history.

**Reviews** groups evidence by finding and attempt. Each attempt contains its proposal experiments, independent checks and integration verification. Source evidence and early deferred experiments stay linked. **All packets** retains the complete chronological archive, including evidence without a finding.

Open **Evolution → Evaluator models and harnesses** to select Codex, Claude Code, OpenCode or Pi for all stages or individual stages. Model IDs and reasoning settings can inherit recommendations, use the harness default, or be overridden. Provider authentication stays with the installed CLI. Changing settings affects future invocations; running work keeps its original settings.

The Codex recommendations are `gpt-6.2-sol` / high for investigation, acceptance and independent review; `gpt-6.2-astra` / high for proposals; `gpt-6.2-sol` / medium for integration verification; and `gpt-6-luna` / low for prediction judgments. Other harnesses start with their native model/reasoning defaults so Codex model IDs are not sent to an incompatible provider. Mechanical predictions continue to run without an LLM.

Codex supports the workspace sandbox. Claude Code 2.1.285 or newer supports enforced workspace execution on macOS, Linux and WSL2; the adapter disables unsandboxed fallback and performs edits through its sandboxed shell. OpenCode directory permissions do not isolate arbitrary shell commands, and Pi has no workspace sandbox: select read-only access or explicitly opt into full host access for their execution stages. Evidence-only judges cannot execute tools in Claude Code, OpenCode or Pi and retain the read-only Codex judge policy. Installed versions and configured model capabilities are checked by the CLI; GDLI never silently substitutes another harness or model.

Use **Copy review context** on a proposal, delivered change, finding or evidence packet to continue the review in your preferred agent harness. It copies a fresh text summary with exact candidate revisions, recorded decisions, acceptance criteria, evidence links and commands to retrieve the complete saved history, diff and packets. Copying never approves delivery or starts an evaluator. Clipboard restrictions show selectable text for manual copying. Dashboard links are local; another machine needs the matching checkout, Git commits and saved `.gdli` evidence.

Deferred, rejected and merged findings link to their recorded decision. Finding details show the evaluator’s note, decision time and frozen experiment evidence, plus Evolution’s decision history across reopened cycles. These are the recorded explanations, not a new assessment of the finding. Deferral stops automatic proposal work until the finding is explicitly reopened; it does not imply that the issue is unimportant or approve a patch left in an experiment.

On **Evolution → Evaluator allowances**, adjust daily invocations, daily runtime, runtime per invocation and consecutive operational failures. Each accepts **Unlimited**. Save applies to future evaluator launches and preserves recorded usage, acceptance criteria and delivery approval. Daily allowances reset at midnight UTC. Unlimited runtime still permits cancellation with `gdli-evolve stop`.

The default Codex sandbox can block Godot’s loopback connections or user-data files. For a trusted project whose validation needs host access, set `"execution":{"sandbox":"danger-full-access"}` in `.gdli/evolution/config.json`. This explicitly runs non-judge Codex stages with approvals and sandbox bypassed. The default remains restricted, and evidence-only judging remains read-only. Access settings and evaluator allowances are independent of delivery approval.

```sh
node addons/gdli_evolution/cli.js status F-ID
node addons/gdli_evolution/cli.js history F-ID
```

Replace `F-ID` with the actual ID. These commands return JSON. To request a check immediately, run `node addons/gdli_evolution/cli.js tick`. Each manual check runs at most one agent stage, and a small amount of activity may still be below the review threshold. A manual check can also run with automatic reviews disabled.

## Review waiting proposals and delivered changes

Run `gdli status` to see warnings about proposals waiting for your approval. In `gdli traces dashboard`, open **Evolution**. Waiting proposals show the reason review is required, changed files, the exact candidate diff, and approval/rejection controls. Enter a review note before approving. When the original baseline still matches, approval delivers that exact commit. If an earlier approval advanced the same branch, Git first integrates the reviewed patch in an isolated checkout and an agent verifies its frozen comparisons against the new baseline. A clean, verified integration is delivered using your original approval note; its history links back to the candidate you reviewed. Human-approved comparisons may use completed process/assertion results without GDLI trace citations; automatic delivery still requires matching recorded GDLI events. Conflicts, incomplete comparisons or failed verification stay pending with an explanation. Changed policy, replacement candidates or a different branch require a new review.

Each waiting proposal starts with a compact **Approval summary**: the finding, recorded validation results, the intended behavior and file scope, and what approving will do to the local branch. Results that still need manual evidence review are labelled accordingly. Expand **Full proposal and review notes** for the complete explanations and experiment links, and inspect **Review exact diff** before approving. If the checkout has local changes, authorized delivery waits until it is ready; later development use is then monitored.

You can approve several proposals while verification runs. Each click saves the exact decision and review note on the host before showing **Approval saved**. A detached runner processes saved decisions in order; you can refresh or leave after that acknowledgement. Reopening the dashboard shows queued, verifying, delivered or failed requests and recovers interrupted work. Stop cancels both active verification and queued decisions from that generation. A changed proposal still needs fresh review.

**Delivered changes** lists every landed attempt, including automatic and human-approved deliveries, its monitoring status, and its Git commit. Remote commit links work after the commit has been pushed. The dashboard also shows a `git show` command and a local diff view for commits that exist only on your machine.

Terminal approval is available too. Copy the finding revision and full candidate SHA from status or the dashboard.

```sh
gdli-evolve approve F-ID --revision N --candidate SHA --note "Reviewed the exact patch and comparison"
gdli-evolve reject F-ID --revision N --candidate SHA --note "Reason for rejecting this candidate"
```

The default automatic scope covers GDLI command modules, ordinary CLI/core behavior, documentation and skills. Evolution's controller/evaluators, trusted trace/checker and dashboard approval code, maintainer standards, agent configuration, dependency manifests and files outside that scope require review. A mixed candidate waits as a whole. Customize `delivery.automaticPaths` or select `delivery.mode: "review"` in `.gdli/evolution/config.json`; protected files still require approval. The [technical reference](REFERENCE.md) describes the exact policy and acceptance contract.

## Follow the work as a human

Use the **core GDLI dashboard** to browse command activity, inspect an agent's failures and review the evidence behind findings. Evolution's CLI exposes prediction progress, retries, escalations and attempt history. Both use the project's local trace and finding records. Starting the dashboard opens access to that evidence. Enabling Evolution starts automatic improvement work, and Godot warnings surface evaluator errors and escalated finding IDs.

Command metadata is recorded by default. To include argument values and intent text in future calls, run `gdli traces parameters on`. These values can include paths and scripts. A burst's **Show transcript** control can retrieve matching conversation excerpts when local agent history is available. Setup and capture settings are covered in the [tracing and evidence guide](../godot_agent_cli/cli/docs/TRACING.md).

Use `gdli-evolve stop` to stop the listener, pause delivery and cancel a running evaluator and its subprocesses. The command acknowledges success after cancellation; `gdli-evolve resume` permits new work and restarts the listener when the add-on is enabled. Closing the editor leaves the listener running. Disable the add-on to stop automatic work, or use `stop` to cancel it explicitly. A Git delivery that finished before the cancellation fence remains recorded in history.

Default limits permit 24 evaluator invocations and 60 minutes of reserved/used evaluator runtime per UTC day, with a 10-minute limit per invocation and three consecutive operational failures per job. Failed calls count. These are work limits, not a dollar cap. Status exposes current use and configured limits.

After repairing an operational failure, use `gdli-evolve retry F-ID --revision N --note "What was repaired"`. A blocked investigator packet can be retried with `gdli-evolve retry E-PACKET-ID --note "What was repaired"`. Status lists blocked job IDs. These actions record the recovery without resetting acceptance criteria, candidate allowances or daily usage.

Experiment comparisons record command parameters inside their isolated baseline/candidate worktrees so the frozen checks can be matched to their evidence. This does not enable parameter capture for ordinary development in your project. Acceptance evidence and agent jobs can be sent through your configured Codex provider; local log storage does not imply offline evaluation.

Keep the project's `.gdli/` directory to retain evidence and attempt history. Failed live predictions preserve the delivered commit; they do not reset your branch. Evolution can prepare another bounded attempt, and you can inspect the original commit to prepare a fix or revert against current work. Pushing the repository and distributing builds follow your release process.

## Technical reference

Predictions can use a JavaScript check, a plain-language question evaluated by an agent, or both. The [technical reference](REFERENCE.md) covers prediction examples, evidence windows, event-driven scheduling, attempt journals, crash recovery, and custom runners. If Godot cannot find Node on its PATH, set `GDLI_EVOLUTION_NODE` to the executable's absolute path.
