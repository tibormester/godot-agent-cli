@tool
extends EditorPlugin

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
	# The detached listener writes receipts instead of owning an editor pipe.
	# This timer only surfaces notices; it never schedules or owns Evolution work.
	var notices := Timer.new()
	notices.wait_time = 5.0
	notices.timeout.connect(_show_notices)
	add_child(notices)
	notices.start()
	var root := ProjectSettings.globalize_path("res://")
	var script := ProjectSettings.globalize_path("res://addons/gdli_evolution/listener.js")
	var node := OS.get_environment("GDLI_EVOLUTION_NODE")
	# The editor bootstraps the shared listener; closing it leaves automatic work
	# running. Explicit stop still cancels evaluators through the delivery fence.
	var pid := OS.create_process(node if not node.is_empty() else "node", [script, "start", root])
	if pid == -1:
		_notify("node", "Could not start Node.js. Set GDLI_EVOLUTION_NODE to its executable path.")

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
