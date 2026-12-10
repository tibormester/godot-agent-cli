extends RefCounted
## Re-parse scripts from disk without replacing resources already loaded in the game.
## The live verb and the headless checker share this implementation.

# Logger was added in Godot 4.5. Load its subclass only on engines that provide it,
# so this checker itself still parses on older releases.
const COMPILER_LOGGER := """
extends Logger

var owner := OS.get_thread_caller_id()
var entries := []

func _log_error(_function: String, file: String, line: int, code: String, rationale: String, _notify: bool, kind: int, _backtraces: Array[ScriptBacktrace]) -> void:
	if kind == ERROR_TYPE_SCRIPT and file.begins_with("res://") and file.ends_with(".gd") and OS.get_thread_caller_id() == owner:
		entries.append({"file": file, "line": line if line > 0 else null, "message": rationale if not rationale.is_empty() else code})
"""

static func run(root := "res://") -> Dictionary:
	var failures: Array[String] = []
	var diagnostics: Array[Dictionary] = []
	var seen := {}
	var logger := _make_logger()
	for path: String in script_files(root):
		var errors := _check_script(path, logger)
		if not errors.is_empty():
			failures.append(path)
		for diagnostic: Dictionary in errors:
			if not seen.has(diagnostic):
				seen[diagnostic] = true
				diagnostics.append(diagnostic)
	if logger != null:
		OS.call("remove_logger", logger)
	return {"failures": failures, "diagnostics": diagnostics}


static func _make_logger() -> Object:
	if not ClassDB.class_exists("Logger") or not OS.has_method("remove_logger"):
		return null
	var adapter := GDScript.new()
	adapter.source_code = COMPILER_LOGGER
	if adapter.reload() != OK:
		return null
	var logger: Object = adapter.new()
	OS.call("add_logger", logger)
	return logger


static func _check_script(path: String, logger: Object) -> Array[Dictionary]:
	var script := GDScript.new()
	if not script.has_method("set_path_cache"):
		return _check_in_process(path)
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return [_diagnostic(path, null, "Could not read script: " + error_string(FileAccess.get_open_error()))]
	script.call("set_path_cache", path)
	script.source_code = file.get_as_text()
	if logger != null:
		logger.set("entries", [])
	var status := script.reload()
	if status == OK:
		return []
	if logger != null:
		var captured: Array[Dictionary] = []
		captured.assign(logger.get("entries"))
		if not captured.is_empty():
			return captured
	# Older reload() implementations can lose relative imports and class names.
	# The native loader confirms failures when no real source path was logged.
	return _check_in_process(path)


# Older engines don't expose error details from reload(). Ask the native script
# checker for the message and location. Some versions print parse errors even
# when the exit status is zero, so check the output as well.
static func _check_in_process(path: String) -> Array[Dictionary]:
	var output: Array = []
	var args := ["--headless", "--path", ProjectSettings.globalize_path("res://"), "--script", path, "--check-only"]
	var status := OS.execute(OS.get_executable_path(), args, output, true)
	var diagnostics: Array[Dictionary] = []
	var site := RegEx.create_from_string("\\((res://[^\\r\\n]+\\.gd):(-?\\d+)\\)\\s*$")
	var pending := ""
	var log := "".join(output)
	for raw: String in log.split("\n"):
		var line := raw.strip_edges()
		if line.begins_with("SCRIPT ERROR:"):
			if not pending.is_empty():
				diagnostics.append(_diagnostic(path, null, pending))
			pending = line.trim_prefix("SCRIPT ERROR:").strip_edges()
		elif not pending.is_empty():
			var location := site.search(line)
			if location != null:
				var line_number := int(location.get_string(2))
				var file := location.get_string(1)
				if not FileAccess.file_exists(file):
					file = _decoded_location(file)
				diagnostics.append(_diagnostic(file, line_number if line_number > 0 else null, pending))
				pending = ""
	if not pending.is_empty():
		diagnostics.append(_diagnostic(path, null, pending))
	if status != 0 and diagnostics.is_empty():
		diagnostics.append(_diagnostic(path, null, "Godot's script checker exited with status %d." % status))
	return diagnostics


# Older Windows builds can decode subprocess UTF-8 as Latin-1.
static func _decoded_location(file: String) -> String:
	var bytes := PackedByteArray()
	for index in file.length():
		var code := file.unicode_at(index)
		if code > 255:
			return file
		bytes.append(code)
	var decoded := bytes.get_string_from_utf8()
	return decoded if decoded.to_utf8_buffer() == bytes and FileAccess.file_exists(decoded) else file


static func _diagnostic(file: String, line: Variant, message: String) -> Dictionary:
	return {"file": file, "line": line, "message": message}


static func script_files(dir_path: String) -> Array:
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
				out.append_array(script_files(dir_path.path_join(name)))
		elif name.ends_with(".gd"):
			out.append(dir_path.path_join(name))
		name = d.get_next()
	d.list_dir_end()
	return out
