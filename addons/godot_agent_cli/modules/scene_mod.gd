extends RefCounted
## scene module — structural tree + open/persist. Paths are relative to the scene root.

var s

func register_into(server) -> void:
	s = server
	s.registry.register("scene", "scene tree", _tree, {
		"result_type": TYPE_DICTIONARY,
		"help": "Read the hierarchy of a scene or subtree, including paths, classes, and scripts. Use inspect for a snapshot with properties and @refs.",
		"examples": ["--editor --depth 2", "--game --root HUD --depth 1"],
		"target": "auto",
		"args": [
			{"name": "--root", "type": "string", "required": false, "default": "", "help": "subtree root (path or @ref)"},
			{"name": "--depth", "type": "int", "required": false, "default": 20, "help": "max depth"},
		],
	})
	s.registry.register("scene", "scene load", _load, {
		"result_type": TYPE_DICTIONARY,
		"help": "Open a scene tab with --editor or replace the current scene with --game. Returns the scene path. Omit the path to load the project main scene.",
		"examples": ["--editor res://level.tscn"],
		"target": "auto", "async": true,
		"args": [
			{"name": "path", "type": "string", "required": false, "default": "", "help": "res:// scene path"},
			{"name": "--main", "type": "bool", "required": false, "default": false, "help": "load the project main scene (default)"},
		],
	})
	s.registry.register("scene", "scene save", _save, {
		"result_type": TYPE_DICTIONARY,
		"help": "persist the scene to its .tscn (editor save; game pack+save).",
		"target": "editor",
		"args": [{"name": "--path", "type": "string", "required": false, "default": "", "help": "save-as path"}],
	})

func _tree(p: Dictionary) -> Variant:
	var root = s.target_root()
	if str(p.get("root", "")) != "":
		root = s.resolve_node(str(p["root"]))
	if root == null:
		return s.err("not_found", "no scene open / root not found")
	return _node_tree(s.target_root(), root, int(p.get("depth", 20)), 0)

func _node_tree(scene_root: Node, node: Node, depth: int, d: int) -> Dictionary:
	var e := {
		"name": str(node.name),
		"type": node.get_class(),
		"path": "." if node == scene_root else str(scene_root.get_path_to(node)),
	}
	var scr = node.get_script()
	if scr != null and scr.resource_path != "":
		e["script"] = scr.resource_path
	var kids := []
	if d < depth:
		for c in node.get_children():
			kids.append(_node_tree(scene_root, c, depth, d + 1))
	elif node.get_child_count() > 0:
		e["child_count"] = node.get_child_count()
	e["children"] = kids
	return e

func _load(p: Dictionary) -> Variant:
	var path := str(p.get("path", ""))
	if bool(p.get("main", false)):
		path = ""
	if path.is_empty():
		path = str(ProjectSettings.get_setting("application/run/main_scene", ""))
	if path.is_empty():
		return s.err("bad_params", "No project main scene is configured. Pass a res:// path to the scene you want to load.")
	if s.is_editor():
		var ei = s.editor_interface()
		if ei == null:
			return s.err("editor_only", "EditorInterface unavailable")
		var scene_path := ProjectSettings.localize_path(path)
		if path.begins_with("uid://"):
			var uid := ResourceUID.text_to_id(path)
			if not ResourceUID.has_id(uid):
				return s.err("not_found", "unknown scene UID: " + path)
			scene_path = ResourceUID.get_id_path(uid)
		if not FileAccess.file_exists(scene_path):
			return s.err("not_found", "scene file not found: " + scene_path)
		ei.open_scene_from_path(scene_path)
		await s.get_tree().process_frame
		var root: Node = ei.get_edited_scene_root()
		if root == null or root.scene_file_path != scene_path:
			return s.err("handler_error", "editor could not open scene: " + scene_path)
		return {"scene": path}
	var e = s.get_tree().change_scene_to_file(path)
	if e != OK:
		return s.err("handler_error", "change_scene failed: " + error_string(e))
	await s.get_tree().process_frame
	return {"scene": path}

func _save(p: Dictionary) -> Variant:
	var path := str(p.get("path", ""))
	if s.is_editor():
		var ei = s.editor_interface()
		if ei == null:
			return s.err("editor_only", "EditorInterface unavailable")
		var root: Node = s.target_root()
		if root == null:
			return s.err("not_found", "no scene open in the editor")
		var destination := root.scene_file_path if path.is_empty() else ProjectSettings.localize_path(path)
		if destination.is_empty():
			return s.err("bad_params", "unsaved scene requires --path")
		if not DirAccess.dir_exists_absolute(destination.get_base_dir()):
			return s.err("not_found", "save directory not found: " + destination.get_base_dir())
		# An existing file alone cannot confirm an in-place save. The editor clears
		# the marked tab after writing, even if a prior save-as changed its filename.
		var tab_path: Variant = null
		var saved_paths: Array[String] = []
		var on_scene_saved := func(saved_path: String): saved_paths.append(saved_path)
		var plugin: Node = s.get_parent()
		var watch_notification := false
		var previous_mtime := -1
		var previous_hash := ""
		if root.scene_file_path == destination:
			if ei.has_method("get_unsaved_scenes"):
				tab_path = _editor_tab_path(ei, root)
			if tab_path != null:
				ei.mark_scene_as_unsaved()
			else:
				if FileAccess.file_exists(destination):
					previous_mtime = FileAccess.get_modified_time(destination)
					previous_hash = FileAccess.get_sha256(destination)
				if plugin.has_signal("scene_saved"):
					watch_notification = true
					plugin.connect("scene_saved", on_scene_saved)
		var save_error := OK
		if path.is_empty():
			save_error = ei.save_scene()
		else:
			ei.save_scene_as(destination)
		if watch_notification:
			plugin.disconnect("scene_saved", on_scene_saved)
			if not saved_paths.has(destination):
				return s.err("handler_error", "editor did not save scene: " + destination)
		if save_error != OK:
			return s.err("handler_error", "editor save failed: " + error_string(save_error))
		if root.scene_file_path != destination or not FileAccess.file_exists(destination):
			return s.err("handler_error", "editor could not save scene: " + destination)
		if tab_path != null and ei.get_unsaved_scenes().has(tab_path):
			return s.err("handler_error", "editor still has unsaved changes: " + destination)
		# Older editors notify scene_saved even if the underlying disk write failed.
		# An identical, same-second rewrite is indistinguishable from an untouched file.
		if previous_mtime >= 0 and not _file_changed(destination, previous_mtime, previous_hash):
			return s.err("save_unconfirmed", "could not confirm a write to %s; inspect the file or retry after its modification time can advance" % destination)
		return {"saved": destination if path.is_empty() else path}
	var groot = s.target_root()
	if groot == null:
		return s.err("not_found", "no current scene")
	if path.is_empty():
		path = groot.scene_file_path
	if path.is_empty():
		return s.err("bad_params", "no path and scene has no file path")
	_own_recursive(groot, groot)
	var ps := PackedScene.new()
	var e := ps.pack(groot)
	if e != OK:
		return s.err("handler_error", "pack failed: " + error_string(e))
	e = ResourceSaver.save(ps, path)
	if e != OK:
		return s.err("handler_error", "save failed: " + error_string(e))
	return {"saved": path}

func _editor_tab_path(ei: Object, root: Node) -> Variant:
	# Godot can retain the original tab path after save-as. Empty tabs have no
	# entry in get_open_scene_roots(), so use filesystem evidence if ambiguous.
	var roots: Array = ei.get_open_scene_roots()
	var paths: PackedStringArray = ei.get_open_scenes()
	var index := roots.find(root)
	if roots.size() != paths.size() or index < 0 or paths.count(paths[index]) != 1:
		return null
	return paths[index]

func _file_changed(path: String, previous_mtime: int, previous_hash: String) -> bool:
	var mtime := FileAccess.get_modified_time(path)
	if mtime > 0 and previous_mtime > 0 and mtime != previous_mtime:
		return true
	var checksum := FileAccess.get_sha256(path)
	return not checksum.is_empty() and not previous_hash.is_empty() and checksum != previous_hash

func _own_recursive(node: Node, owner: Node) -> void:
	if node != owner:
		node.owner = owner
	for c in node.get_children():
		_own_recursive(c, owner)
