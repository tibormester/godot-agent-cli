# Godot Agent CLI

GDLI connects your terminal or coding agent to the Godot editor and running game. Inspect scene nodes, send player input, and compare the scene before and after an action.

## Get started

With Node.js 18 or later, run these commands in the Godot 4 project folder that contains `project.godot`.

```sh
npm install --global godot-agent-cli
gdli install .
```

In **Project → Project Settings → Plugins**, enable **Godot Agent CLI**. Open a saved scene in Godot, then inspect it from your terminal.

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
| Review tool usage | [Local traces and evidence](cli/README.md#review-gdli-usage) | [Read online](https://github.com/tibormester/godot-agent-cli/blob/main/addons/godot_agent_cli/cli/README.md#review-gdli-usage) |
| Run parallel playtests | [Named sessions](cli/README.md#run-parallel-sessions) | [Read online](https://github.com/tibormester/godot-agent-cli/blob/main/addons/godot_agent_cli/cli/README.md#run-parallel-sessions) |
| Add a command for your game | [Plugin guide](cli/docs/PLUGINS.md) | [Read online](https://github.com/tibormester/godot-agent-cli/blob/main/addons/godot_agent_cli/cli/docs/PLUGINS.md) |
| Give a coding agent a workflow | [Agent skills](skills/) | [Browse skills](https://github.com/tibormester/godot-agent-cli/tree/main/addons/godot_agent_cli/skills) |
