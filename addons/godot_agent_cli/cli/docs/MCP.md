# Discover GDLI tools in Claude Code and Codex

GDLI includes a local MCP server for tool discovery and image replies. Install and enable **Godot Agent CLI** in the target Godot project. The host starts the MCP connection and GDLI uses the project's normal game and editor sessions.

## Claude Code

From the Godot project directory, load the bundled plugin. Use an absolute path if the add-on is in a separate checkout.

```sh
claude --plugin-dir ./addons/godot_agent_cli/cli
```

Open `/mcp` in Claude Code to confirm the plugin's Godot connection. In a chat, ask Claude to inspect the game or capture a screenshot with GDLI.

For project-scoped setup, run the following from the project directory and add the printed `mcpServers.gdli` entry to `.mcp.json`. Approve the project connection when Claude Code prompts.

```sh
node addons/godot_agent_cli/cli/bin/gdli-mcp.js --config claude
```

## Codex

From the Godot project directory, print the server block and add it to `.codex/config.toml`. Launch Codex in that project and use `/mcp` to check that GDLI is available.

```sh
node addons/godot_agent_cli/cli/bin/gdli-mcp.js --config codex
```

The generated config specifies the exact Node executable, GDLI script and Godot project folder. You can use the packaged `gdli-mcp --config claude` or `gdli-mcp --config codex` command if you installed GDLI from npm. Add `--project` with an absolute project path to generate config from another directory.

## Use the tools

- Start with `gdli_status` to check the active project and session. Use `gdli_launch` if a game or editor needs to start.
- Call `gdli_inspect` with `visible_ui` to find player controls and their `@ref` values. `gdli_click` can use a ref directly and returns a scene diff by default.
- Call `gdli_screenshot` to receive the game or editor viewport as an image in the tool response. Capture from a windowed Godot instance.
- Call `gdli_wait` for a node, signal, property value, or GDScript condition. Use `gdli_check` and `gdli_class_info` for script and API diagnostics.

The MCP server exposes a curated set of GDLI operations. Use [the CLI](../README.md) for other verbs and project extensions. Tools use the same trace settings and `GDLI_SESSION` as the CLI. A GDScript condition passed to `gdli_wait` runs inside the selected Godot instance.
