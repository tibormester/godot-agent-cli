# OREBRON Godot MCP startup

The benchmark has registered OREBRON Godot MCP as the `benchmark` server and configured the project and Godot executable. Use the MCP tools exposed by that server.

| Work | Tools |
| --- | --- |
| Find project information and resource references | `project_info`, `project_find`, `class_info` |
| Parse GDScript with Godot | `script_check` |
| Start the game and read its output | `game_run`, `game_output`, `game_stop` |
| Inspect the running scene or exercise the UI | `game_scene_tree`, `game_node_get`, `game_input`, `game_wait` |
| Capture the running game | `game_screenshot` after a windowed `game_run` |

The gameplay tools connect to the instance launched by `game_run`. Editor tools require the separate OREBRON editor plugin.

[Upstream setup and tool reference](https://github.com/OREBRON/godot-mcp/blob/ff65bf18f128dbf471336b9710b9ddfe468ca7ce/README.md#setup)
