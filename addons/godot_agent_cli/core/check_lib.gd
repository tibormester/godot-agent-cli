extends RefCounted
## Shared compile-check: re-parse every .gd under a root and return the ones that fail to compile.
## Used by both the `check` server verb (live instance) and tools/check.gd (headless --script fallback),
## so the two hybrid paths share one definition of "compiles".

static func failing_scripts(root := "res://") -> Array:
	var out := []
	for f in _gd_files(root):
		if not _compiles(f):
			out.append(f)
	return out

# Give the compiler the script's own path for relative imports and global class resolution.
# The separate instance lets us check edits on disk while the running scene uses its loaded script.
static func _compiles(path: String) -> bool:
	var gd := GDScript.new()
	# Before Godot 4.4 only the engine's own loader can supply the original path
	# without claiming the live resource. Run its native script check in a separate process.
	if not gd.has_method("set_path_cache"):
		var output := []
		var args := ["--headless", "--path", ProjectSettings.globalize_path("res://"), "--script", path, "--check-only"]
		var status := OS.execute(OS.get_executable_path(), args, output, true)
		if status != 0:
			printerr("".join(output))
		return status == 0
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return false
	gd.call("set_path_cache", path)
	gd.source_code = file.get_as_text()
	return gd.reload() == OK

static func _gd_files(dir_path: String) -> Array:
	var out := []
	if FileAccess.file_exists(dir_path.path_join(".gdignore")):
		return out
	var d := DirAccess.open(dir_path)
	if d == null:
		return out
	d.list_dir_begin()
	var name := d.get_next()
	while name != "":
		if d.current_is_dir():
			if not name.begins_with("."):   # skip .godot / .gdli / other dot-dirs
				out.append_array(_gd_files(dir_path.path_join(name)))
		elif name.ends_with(".gd"):
			out.append(dir_path.path_join(name))
		name = d.get_next()
	d.list_dir_end()
	return out
