# Add a project command to GDLI

Use a plugin to give a game-specific operation a command of its own, such as querying inventory or spawning a wave of enemies. The plugin can call the same gameplay methods as your UI. GDLI handles argument parsing, process selection, help, and scene diffs.

## Register your first command

Create `res://addons/mygame/gdli_module.gd` with the following contents. This example reports the running game's frame rate.

```gdscript
extends RefCounted

func register_into(server) -> void:
	server.registry.register("mygame", "mygame fps", _fps, {
		"help": "Report the current frame rate.",
		"target": "game",
		"args": [],
	})

func _fps(_params: Dictionary) -> Dictionary:
	return {"fps": Performance.get_monitor(Performance.TIME_FPS)}
```

Start the game, or restart it if it was open when you added the file. Each GDLI server scans `res://addons/*/gdli_module.gd` at startup and calls `register_into(server)` on each plugin. Run these commands from the project directory.

```sh
gdli help mygame fps
gdli mygame fps
```

The help shows the command's game target. The command returns an `fps` field with the current reading. The optional arena plugin has examples of commands that call gameplay methods. [Arena walkthrough](https://github.com/tibormester/godot-agent-cli/blob/main/addons/gdli_plugin_example/docs/ARENA.md)

## Describe a command

Call `server.registry.register(module, name, handler, meta)` once per command.

| Field | How GDLI uses it |
| --- | --- |
| `module` | Groups commands in help and controls which commands `gdli config --disable mygame` disables. |
| `name` | The full command name, such as `mygame fps`. Use a project prefix so names remain distinct. GDLI matches the longest registered name. |
| `handler` | A callable that accepts a dictionary of parsed arguments and returns a result or an error. |
| `meta.help` | One line describing the result or action. |
| `meta.target` | `game` for gameplay, `editor` for editor operations, or `auto` for a command that works in either process. Automatic routing prefers a running game. |
| `meta.args` | An array of argument definitions with `name`, `type`, `required`, optional `default`, and `help`. Supported types are `string`, `int`, `float`, `bool`, and `json`. |
| `meta.examples` | Optional array of argument strings used as examples in CLI help. Omit the verb itself from each string. |
| `meta.async` | Set to `true` when the handler awaits a frame, signal, or other asynchronous operation. |
| `meta.result_type` | Optional Godot Variant type for successful results. For example, `TYPE_DICTIONARY` makes a missing dictionary a `handler_error`. Omit it for commands that can return several types, including `null`. |
| `meta.dashboard_hues` | Optional array of hue angles from 0 to 359, one per word of the command name in the trace dashboard. Use `null` for an automatically assigned hue. For `mygame inventory inspect`, `[260, 165, null]` gives `mygame` and `mygame inventory` shared colors and leaves the action color automatic. |

A name such as `path` declares a positional argument. A name such as `--root` declares a flag. The handler reads these as `params["path"]` and `params["root"]`. For optional arguments, use `params.get("root", ".")` or supply a default in the definition.

## Work with the current scene

Save the server passed to `register_into` in a member variable when your handlers need it. Each game or editor process has its own server, refs, and marks. A command runs in one process. If a handler requires a particular context, check `server.is_editor()` before acting and return `server.err("game_only", "Run this command in the game")` or the corresponding editor error.

| Call | Result |
| --- | --- |
| `server.target_root()` | The running game's current scene or the scene being edited. |
| `server.resolve_node(path_or_ref)` | The node at a scene-relative path or a node ref, or `null` when it cannot resolve the target. Use `.` for the scene root. |
| `server.rel_path(node)` | A path relative to the current scene. |
| `server.mint_refs(nodes)` | A list of refs such as `@e1`. Repeated inspections return the same ref for a live node in the same process, including after a rename or reparent. Freeing the node invalidates its ref. |
| `server.screen_pos(path_or_ref)` | The center of a Control or the origin of a Node2D in window-relative input coordinates. Returns `null` for an unsupported or missing target. |
| `server.editor_interface()` | The editor interface in the editor process, otherwise `null`. |
| `server.to_json(value)` and `server.from_json(value)` | Encode Godot values for structured output or decode supported tagged values and expression strings from arguments. |
| `server.call_gdli_string(command)` | Run a registered synchronous command in this process. For an asynchronous command or a frame wait, use `await server.call_gdli_string_async(command)`. |
| `server.err(code, message)` | Return a structured error, for example `not_found` for a missing node or `bad_params` for an invalid argument. |

Return strings, numbers, booleans, arrays, and dictionaries directly. Use `server.to_json(position)` to return a Vector2 as `{"__t":"Vector2","v":[1,2]}`. Use `server.from_json(value)` to read a tagged vector or an expression string such as `"Vector2(1,2)"`.

For an autoload such as `Inventory`, look it up under the scene tree's root. This handler assumes the project exposes an `item_count()` method on that autoload.

```gdscript
func _inventory_count(_params: Dictionary) -> Variant:
	var inventory = server.get_tree().root.get_node_or_null("Inventory")
	if inventory == null:
		return server.err("not_found", "Inventory autoload is missing")
	return {"count": inventory.item_count()}
```

## Verify a command

Run `gdli verbs` to see the registered commands and `gdli help mygame fps` to inspect a command's arguments and target. For a command that changes the scene, append `--diff` to see which nodes or properties changed. For a sequence, save a baseline with `gdli inspect --mark before`, run the commands, then compare with `gdli inspect --diff before` in the same process.

The dispatcher handles snapshots, marks, and ignore patterns for plugins. For custom comparisons, use `server.diff.snapshot(root, depth, full)` and `server.diff.compare(old, new)`. Inspect or adjust the current process's ignore patterns with `server.ignore_list()`, `server.ignore_add(pattern)`, `server.ignore_remove(pattern)`, and `server.ignore_clear()`.

To check how the project behaves with the module turned off, run `gdli config --disable mygame`. The setting persists in the addon's `config.json` and updates the available commands. Restore the module with `gdli config --enable mygame`.
