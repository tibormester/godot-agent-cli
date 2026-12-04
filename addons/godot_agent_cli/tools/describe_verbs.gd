extends SceneTree
## Refresh cli/docs/builtin-verbs.json from the project root with:
## godot --headless --script res://addons/godot_agent_cli/tools/describe_verbs.gd -- --write
## Without --write, prints the live built-in metadata for verification.

const Server := preload("res://addons/godot_agent_cli/core/server.gd")
const CATALOG_PATH := "res://addons/godot_agent_cli/cli/docs/builtin-verbs.json"

func _initialize() -> void:
	var server := Server.new()
	var args := OS.get_cmdline_user_args()
	if "--project" in args and "--write" in args:
		server.free()
		quit(1)
		return
	server.register_commands("--project" in args)
	var commands := server.registry.list_meta()
	server.free()
	var rows := PackedStringArray()
	for command in commands:
		rows.append("  " + JSON.stringify(command))
	var json := "[\n" + ",\n".join(rows) + "\n]\n"
	if "--write" in args:
		var file := FileAccess.open(CATALOG_PATH, FileAccess.WRITE)
		if file == null:
			push_error("Could not write %s" % CATALOG_PATH)
			quit(1)
			return
		file.store_string(json)
	elif "--project" in args:
		print("GDLI_PROJECT_VERBS:" + JSON.stringify(commands))
	else:
		print("GDLI_BUILTIN_VERBS:" + JSON.stringify(commands))
	quit()
