@tool
extends EditorPlugin

var _pipe: FileAccess
var _reader: Thread
var _notices := {}

func _enter_tree() -> void:
	if DisplayServer.get_name() == "headless" and OS.get_environment("GDLI_EVOLUTION_HEADLESS") != "1":
		return
	if OS.get_environment("GDLI_TRACE_REVIEW") == "1" or OS.get_environment("GDLI_TRACE_SOURCE") in ["review", "experiment", "test"] or "--import" in OS.get_cmdline_args():
		return
	_start.call_deferred()

func _start() -> void:
	if not is_inside_tree():
		return
	if not FileAccess.file_exists("res://addons/godot_agent_cli/cli/src/trace-finding-lock.js"):
		_notify("core", "Install the matching Godot Agent CLI add-on from this build.")
		return
	_show_notices()
	var root := ProjectSettings.globalize_path("res://")
	var script := ProjectSettings.globalize_path("res://addons/gdli_evolution/scheduler.js")
	var node := OS.get_environment("GDLI_EVOLUTION_NODE")
	var channel := OS.execute_with_pipe(node if not node.is_empty() else "node", [script, "watch", root], true)
	if channel.is_empty():
		_notify("node", "Could not start Node.js. Set GDLI_EVOLUTION_NODE to its executable path.")
		return
	_pipe = channel["stdio"]
	_reader = Thread.new()
	_reader.start(_receive.bind(_pipe))

func _receive(pipe: FileAccess) -> void:
	# Sleep on the OS pipe. The editor main thread only runs when the scheduler
	# sends a notice. Closing the editor releases the subscriber's stdin.
	while true:
		var line := pipe.get_line()
		if line.is_empty() or line == "stopped":
			return
		_receive_notice.call_deferred(line)

func _receive_notice(line: String) -> void:
	if not is_inside_tree():
		return
	var event: Variant = JSON.parse_string(line)
	if event is Dictionary and not str(event.get("notice", "")).is_empty():
		_notify(str(event.notice), str(event.notice))
	_show_notices()

func _notify(key: String, message: String) -> void:
	if not _notices.has(key):
		_notices[key] = true
		push_warning("GDLI Evolution: " + message)

func _show_notices() -> void:
	const ALERTS := "res://.gdli/evolution/alerts.json"
	const LAST_RUN := "res://.gdli/evolution/last-run.json"
	if FileAccess.file_exists(ALERTS):
		var alerts: Variant = JSON.parse_string(FileAccess.get_file_as_string(ALERTS))
		if alerts is Array:
			for alert in alerts:
				_notify(str(alert.findingId) + "/" + str(alert.revision), "Attempt budget reached for " + str(alert.findingId) + ". Inspect gdli-evolve history " + str(alert.findingId))
	if FileAccess.file_exists(LAST_RUN):
		var result: Variant = JSON.parse_string(FileAccess.get_file_as_string(LAST_RUN))
		if result is Dictionary and result.has("error"):
			_notify(str(result.error), str(result.error))
		elif result is Dictionary and result.get("job", "") == "awaiting-approval":
			var finding_id := str(result.get("findingId", ""))
			_notify("approval/" + finding_id, "Proposal " + finding_id + " is waiting for approval. Open Evolution in gdli traces dashboard, or run gdli-evolve status.")
		elif result is Dictionary and result.get("job", "") == "blocked":
			_notify("blocked/" + str(result.get("findingId", "")), str(result.get("reason", "Evolution work needs attention.")))

func _exit_tree() -> void:
	if _pipe != null:
		_pipe.store_line("stop")
		_pipe.flush()
		if _reader != null and _reader.is_started():
			_reader.wait_to_finish()
		_pipe.close()
		_pipe = null
