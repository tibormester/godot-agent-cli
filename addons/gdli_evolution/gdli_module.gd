@tool
extends RefCounted

## Pin the project revision once per engine process. Re-registering the plugin
## in a running editor must not relabel scripts that the editor already loaded.
func register_into(server) -> void:
	if not server.is_inside_tree():
		return
	const KEY := &"gdli_evolution_startup_revision"
	var enabled: PackedStringArray = ProjectSettings.get_setting("editor_plugins/enabled", PackedStringArray())
	if not enabled.has("res://addons/gdli_evolution/plugin.cfg"):
		if not Engine.has_meta(KEY):
			Engine.set_meta(KEY, "")
		return
	if not Engine.has_meta(KEY):
		var output: Array = []
		var script := ProjectSettings.globalize_path("res://addons/godot_agent_cli/cli/src/trace-revision.js")
		var root := ProjectSettings.globalize_path("res://")
		var node := OS.get_environment("GDLI_EVOLUTION_NODE")
		var revision := ""
		if FileAccess.file_exists(script) and OS.execute(node if not node.is_empty() else "node", [script, root], output) == 0 and not output.is_empty():
			revision = str(output[0]).strip_edges()
		Engine.set_meta(KEY, revision)
	var pinned: String = Engine.get_meta(KEY)
	if not pinned.is_empty():
		server.set_meta(&"gdli_project_revision", pinned)
