---
name: gdli-maintain-extend
description: Use when changing GDLI itself or extending a project with a plugin. Locate client and server code, register a command, and verify its behavior in the game or editor.
---

# Maintain and extend GDLI

The Node.js client sends newline-delimited JSON over local TCP to a GDScript server. The editor plugin hosts one server and the running game hosts another as an autoload. Each writes its port under the project's `.gdli/` directory. Registered commands carry a target of `game`, `editor`, or `auto`. An auto-targeted command goes to one process, with a running game taking priority.

Scene inspection starts at the game’s current scene or the editor’s edited scene. Both servers use the same registry, codec, and diff logic. Each keeps its own live node refs, marks, and ignore patterns.

## Locate the implementation

Paths below are relative to `addons/godot_agent_cli/` in the project.

| Path | Responsibility |
| --- | --- |
| `cli/bin/gdli.js` | Global flags, lifecycle commands, routing calls, and failure logging. |
| `cli/src/router.js` and `cli/src/client.js` | Port discovery, TCP requests, and command lookup and target selection from the registry. |
| `cli/src/timing.js` and `cli/src/launch.js` | Time budgets, process launch and shutdown, editor play control, the headless script checker, and tailing the spawned process's captured stdout/stderr (`gdli logs`). |
| `cli/src/format.js` and `cli/src/install.js` | Output, offline help, and addon installation. |
| `plugin.gd` and `core/server.gd` | Editor integration, the game autoload, plugin discovery, command dispatch, refs, and per-process session state. |
| `core/registry.gd` and `core/config.gd` | Command metadata and the disabled modules stored in `config.json`. |
| `core/codec.gd` and `core/diff.gd` | Godot value encoding, snapshot capture, change comparison, and path filters. |
| `core/eval_base.gd` | Scene root, arguments, and the in-process command bridge for eval scripts. |
| `core/check_lib.gd` and `tools/check.gd` | Shared script checking and its headless entry point. |
| `modules/*_mod.gd` | Built-in command registration and handlers, organized by module. |

## Add a command

1. For a built-in, add a registration and handler in the relevant `modules/*_mod.gd`. For a project-specific command, create `addons/<name>/gdli_module.gd` and expose `register_into(server)`. The server discovers plugins at startup. [Plugin authoring guide](../../cli/docs/PLUGINS.md)
2. Call `server.registry.register(module, name, handler, meta)`. Choose a descriptive name, set the target and one-line help, and describe positionals and flags in `meta.args`. The client discovers the command through the registry.
3. Read parsed arguments from the handler's dictionary. Return JSON-compatible data or `server.err(code, message)`. Use the shared codec for Godot values. Set `async` on a handler that awaits work. Implement process-specific checks in the handler when needed.
4. Run the target process, find the command with `gdli verbs`, and check `gdli help <verb>`. Exercise a normal case and an error case. For a mutation, check the result with `--diff`. For player interactions, compare the resulting scene state with before and after screenshots.

## Implementation details

- Reuse `server.resolve_node(path_or_ref)` for scene-relative paths and refs. A ref follows a node across renames and reparenting while it remains alive in the same process.
- Let the dispatcher handle diffs and marks. Use a distinct method name for a handler so it does not override Godot's `_get` or `_set` virtual method. Specify a type or use an untyped assignment when GDScript cannot infer a type from a Variant-returning call.
- For a new global `class_name`, open the project in the editor or run a Godot import to build the class cache. The inline eval implementation resolves its base script by resource path.
- For editor screenshots, preserve the switch to the 2D or 3D workspace, render, capture, and restore sequence. Test editor and game behavior separately when changing their shared code.
- Timing flags limit the client's wait. Code already running on Godot's main thread can continue after a timeout. On Windows, launch the Godot GUI executable directly so GDLI can track its process. End the test sessions you started and check `gdli status`.

## Build release packages

From the repository root, run `npm run package`. It writes both archives to `addons/godot_agent_cli/dist/`. The npm tarball contains the core addon, CLI, documentation, and skills from the working tree. The manual-install ZIP includes both the core addon and the optional arena example. Commit the release changes before building so `git archive HEAD` includes them in the ZIP.
