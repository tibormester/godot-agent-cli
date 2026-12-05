---
name: gdli-develop-debug
description: Use when developing or debugging a Godot project with GDLI. Inspect and edit the live scene tree, locate changes with diffs, filter output, and run GDScript through eval.
---

# Develop and debug with GDLI

Run commands from the Godot project directory. Use `gdli status` to see which processes are available. When a server is running, `gdli verbs` lists the commands enabled for the project and `gdli help <verb>` shows a command's arguments.

When tracing a run, put its purpose on the first command, e.g. `gdli --intent "Find which control consumes the inventory click" inspect --game --ui`. Later calls in the same chat and playtest inherit the label. Update it when the question changes.

## Choose a session

| Task | Command |
| --- | --- |
| Start the project game | `gdli launch`. Use `--scene res://path/to/scene.tscn` to choose a scene. |
| Work in the editor | `gdli launch --editor`. Use `gdli launch --in-editor` to play its current scene. |
| Target an existing process | Add `--game` or `--editor`. For auto-targeted commands the client prefers a running game, then the editor. Input targets the game. File operations and `scene save` target the editor. |
| Compile-check project scripts | `gdli check` uses a running server when available or invokes headless Godot. |
| Read the engine's own console output | `gdli logs [--tail <n>]` (default 50 lines) — the spawned Godot process's stdout/stderr, not GDLI's command log. Auto-routes like other commands. |
| End a session | `gdli kill --game` or `gdli kill --editor` stops the corresponding GDLI-managed process on Windows. Use `gdli kill --in-editor` to stop a game launched through the editor. |

When a command needs a server, GDLI can start Godot. Set `GODOT_BIN` or pass `--godot <path>` to select the executable. Bare `gdli eval` with code uses a temporary headless game when no server is available. Pass `--headless` on another server command to request a headless run when both processes are offline.

For a slow operation, `--timewarning 5s` reports that the client is still waiting. `--timeout 30s` limits how long the client waits for a response. Godot can continue processing after a client timeout. Set these options on `launch` for session defaults or on a command to override them.

## Inspect the scene and verify a change

1. Run `gdli inspect --depth 2` to list nodes in the first few levels of the current scene. Use `gdli inspect --ui` for visible Controls and their rectangles. Paths are relative to the scene root, written as `.`.
2. Select the relevant path or `@eN` ref from the output. Use `gdli inspect --root <path>` for a subtree, `--full` for storage properties, or `gdli node get <path> --grep <regex>` to filter property names.
3. For a single change, append `--diff` to the command. For a multi-step change, first run `gdli inspect --mark before`, perform the actions, then run `gdli inspect --diff before` in the same process. `gdli mark` lists saved checkpoints. Reusing a mark name replaces the baseline.
4. Read the `added`, `removed`, and `changed` entries. Use `--data` with `--diff` to also print the command's return value. For deferred effects, choose one of `--ticks 1` (process frame), `--physics 1` (physics frame), or `--time 0.5` (seconds). These wait after the command with or without a diff or mark; requested snapshots happen after the wait. The synchronous `gdli("command")` bridge rejects wait flags, so put the wait on the outer CLI command when using it from eval.

To exclude unrelated changes from one diff, use a scene-relative pattern such as `--ignore "UI/Clock"` or a comma-separated list. For a repeated comparison, `gdli ignore add UI/Clock` skips that subtree in subsequent diff snapshots for this process. `gdli ignore list` shows active patterns and `gdli ignore remove UI/Clock` restores it.

## Edit and script

- **Scene and nodes.** Use `scene tree`, `scene load`, and `scene save` for scenes. Use `node add`, `node set`, `node remove`, `node reparent`, `node attach`, `node detach`, and `node call` for individual nodes. Use `class list` and `class info <Class>` to discover engine types.
- **Arguments.** `node set` accepts a single value such as `'Vector2(1,2)'` or a tagged JSON vector. `node add --props` takes a JSON object, while `node call --args` takes a JSON array. Values inside either are decoded by the GDLI codec.
- **GDScript.** Run a short expression, a statement block, or a script file with `gdli eval`. The script can access `root` (the scene root), `argv` (trailing arguments for a handle or file), and `gdli("command")` to run a registered synchronous verb in the same process. Use `gdli eval --file <path>` to run a file. Its default entry is `func run()` or `func run(argv)`, and `--entry` selects another function.

For example, save a scene query and run it again as the scene changes.

```sh
gdli eval --save child_count 'root.get_child_count()'
gdli eval '@child_count'
```

Saved handles are local to the project in `.gdli/handles/`. List them with `gdli eval --list`. Put shared project commands in a plugin. After a failed command, the terminal shows the error message. The session's `failures.log` stores the verb and error code. Argument values require a project-level opt-in.
