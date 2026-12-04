# Godot Agent CLI

GDLI connects your terminal or coding agent to the Godot editor and running game. Inspect scene nodes, send player input, and compare the scene before and after an action.

## Get started

With Node.js 18 or later, run these commands in the Godot 4 project folder that contains `project.godot`.

```sh
npm install --global godot-agent-cli
gdli install .
```

The single package installs **Godot Agent CLI** and **GDLI Evolution** as separate add-ons. In **Project → Project Settings → Plugins**, enable **Godot Agent CLI** to inspect a saved scene. Enable **GDLI Evolution** there when you want autonomous project updates.

```sh
gdli status
gdli inspect --editor --depth 1
```

Look for `editor: up` in the status output. Read `.` for the scene root and the other entries for its immediate children. Each has a node reference you can use in later commands.

If you installed the add-on through the Godot Asset Library, enable it and use the bundled client from the same project folder. [Godot Asset Library listing](https://godotengine.org/asset-library/asset/5295)

```sh
node addons/godot_agent_cli/cli/bin/gdli.js inspect --editor --depth 1
```

## Documentation

| Guide | In the installed add-on | On GitHub |
| --- | --- | --- |
| Inspect, playtest, and debug | [CLI manual](cli/README.md) | [Read online](https://github.com/tibormester/godot-agent-cli/blob/main/addons/godot_agent_cli/cli/README.md) |
| Run parallel playtests | [Named sessions](cli/README.md#run-parallel-sessions) | [Read online](https://github.com/tibormester/godot-agent-cli/blob/main/addons/godot_agent_cli/cli/README.md#run-parallel-sessions) |
| Add a command for your game | [Plugin guide](cli/docs/PLUGINS.md) | [Read online](https://github.com/tibormester/godot-agent-cli/blob/main/addons/godot_agent_cli/cli/docs/PLUGINS.md) |
| Give a coding agent a workflow | [Agent skills](skills/) | [Browse skills](https://github.com/tibormester/godot-agent-cli/tree/main/addons/godot_agent_cli/skills) |
| Track and test autonomous project changes | [GDLI Evolution](../gdli_evolution/README.md) | [Read online](https://github.com/tibormester/godot-agent-cli/blob/main/addons/gdli_evolution/README.md) |

## Review a playtest

After a gameplay command, run `gdli traces dashboard` and open the local URL it prints. Select a burst to inspect its calls. To freeze evidence, run `gdli traces prepare` in a second terminal and open **Reviews** in the dashboard. Recording is on by default and argument values are opt-in. [Harness setup and tracing guide](cli/docs/TRACING.md)
