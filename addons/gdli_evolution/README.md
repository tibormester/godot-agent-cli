# GDLI Evolution

GDLI records command activity as you develop your game. Its local dashboard lets you see what agents tried, where commands failed, and which steps took repeated attempts. Evolution uses that evidence to prompt agents to remove blockers by autonomously improving the project. It then watches later use to check whether each change helped.

Evolution comes bundled with GDLI and starts disabled. Once enabled, it can update the game's commands, the project's installed GDLI add-ons, and other project files. Changes land on the local project branch after an independent agent checks them. You can review the evidence and change history as development continues.

## Quick start

You need a Godot 4 project, Git, Node.js 18 or later, and the Codex CLI installed and signed in. Run these commands in the folder containing `project.godot`.

```sh
npm install --global godot-agent-cli
gdli install .
```

1. In Godot, open **Project → Project Settings → Plugins** and enable **Godot Agent CLI** and **GDLI Evolution**. Both add-ons are included in the same download, including the Godot Asset Library ZIP.
2. Commit the installed add-ons and settings on your project branch. Evolution needs a clean Git checkout to deliver changes and attribute later commands to them.
3. Keep the editor open and use GDLI normally. Evolution uses your local Codex sign-in to run its agents. Restart an already-running game after enabling Evolution so its commands carry the project revision.

To see command activity in your browser, run the following from the project folder.

```sh
gdli traces dashboard
```

Open the local URL it prints. This starts a small local web server in the terminal. Leave it running while browsing and press Ctrl+C to stop it. The dashboard can read saved logs with Godot closed. Evolution's automatic worker runs while its enabled editor is open.

## Try a development review

With a saved scene open in the editor, inspect it and open the dashboard.

```sh
gdli inspect --editor --depth 1
gdli traces dashboard
```

In **Bursts**, open the recent activity to see the inspection's outcome, duration and related calls. A burst groups related commands into one development episode. Use **Failed calls** on **Overview** to find episodes where an agent hit a blocker. **Reviews** shows saved evidence packets and findings, with links back to the calls supporting each claim. **Documentation** contains the command reference and a shell for trying commands.

For example, an agent might repeatedly fail to select a target after inspecting it. As enough development evidence accumulates, Evolution can investigate that pattern, propose a clearer inspection result, test it, and have another agent check the change. An approved candidate lands automatically in the local project repository.

Each change includes a prediction of what should improve. Evolution waits for relevant commands made after that change before testing the prediction. If nobody has used the affected command yet, it keeps waiting. A failed prediction reopens the same finding so the next attempt can use the previous results. By default, after three proposed candidates in a cycle, an unsuccessful check or prediction escalates the finding for your attention.

Checks start after **one hour without ordinary development commands**, provided the editor is open. New activity resets that deadline. At that point Evolution checks whether there is enough evidence for an investigation or prediction test. You can inspect its progress in a second terminal.

```sh
node addons/gdli_evolution/cli.js status
```

Use a finding ID from that output to inspect its current state and full attempt history.

```sh
node addons/gdli_evolution/cli.js status F-ID
node addons/gdli_evolution/cli.js history F-ID
```

Replace `F-ID` with the actual ID. These commands return JSON. To request a check immediately, run `node addons/gdli_evolution/cli.js tick`. Each manual check runs at most one agent stage, and a small amount of activity may still be below the review threshold. A manual check can also run with automatic reviews disabled.

## Follow the work as a human

Use the **core GDLI dashboard** to browse command activity, inspect an agent's failures and review the evidence behind findings. Evolution's CLI exposes prediction progress, retries, escalations and attempt history. Both use the project's local trace and finding records. Starting the dashboard opens access to that evidence. Enabling Evolution starts automatic improvement work, and Godot warnings surface evaluator errors and escalated finding IDs.

Command metadata is recorded by default. To include argument values and intent text in future calls, run `gdli traces parameters on`. These values can include paths and scripts. A burst's **Show transcript** control can retrieve matching conversation excerpts when local agent history is available. Setup and capture settings are covered in the [tracing and evidence guide](../godot_agent_cli/cli/docs/TRACING.md).

Disable **GDLI Evolution** in Godot's Plugins settings to stop automatic reviews. Keep the project's `.gdli/` directory to retain evidence and attempt history across restarts. Evolution delivers commits to the local project branch. Pushing the repository and distributing builds follow your project's release process.

## Technical reference

Predictions can use a JavaScript check, a plain-language question evaluated by an agent, or both. The [technical reference](REFERENCE.md) covers prediction examples, evidence windows, event-driven scheduling, attempt journals, crash recovery, and custom runners. If Godot cannot find Node on its PATH, set `GDLI_EVOLUTION_NODE` to the executable's absolute path.
