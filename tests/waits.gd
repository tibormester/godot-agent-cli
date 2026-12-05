extends SceneTree

class WaitServer extends "res://addons/godot_agent_cli/core/server.gd":
	var scene: Node
	var reply: Dictionary
	var executions := 0

	func _ready() -> void:
		pass

	func target_root() -> Node:
		return scene

	func _send(_client: Dictionary, response: Dictionary) -> void:
		reply = response

	func clock(_params: Dictionary) -> Dictionary:
		executions += 1
		return {"ticks": Engine.get_process_frames(), "physics": Engine.get_physics_frames(), "time": Time.get_ticks_msec()}

	func request(tokens: Array) -> Dictionary:
		reply = {}
		await _handle({}, JSON.stringify({"id": "wait-test", "cmd": "__gdli_run", "params": {"tokens": tokens}}))
		return reply

var failed := false

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	var scene := Node2D.new()
	root.add_child(scene)
	var server := WaitServer.new()
	server.scene = scene
	root.add_child(server)
	server.registry.register("test", "clock", server.clock, {"result_type": TYPE_DICTIONARY})
	for asynchronous in [false, true]:
		for mode in [["ticks", "4", 4], ["physics", "4", 4], ["time", "0.05", 50]]:
			var before: Dictionary
			if asynchronous:
				before = await server.call_gdli_string_async("clock --" + mode[0] + " " + mode[1])
			else:
				var response := await server.request(["clock", "--" + mode[0], mode[1]])
				_check(response.get("ok") == true and not response.has("diff") and not response.has("marked"), response)
				before = response.get("data", {})
			# Engine counters are committed after frame signals. Observe on the
			# next frame, as a subsequent CLI clock query would, rather than
			# reading a counter from inside the signal that resumed the wait.
			await process_frame
			var after := server.clock({})
			_check(after[mode[0]] - before.get(mode[0], after[mode[0]]) >= mode[2], [asynchronous, mode, before, after])
		_check(server._marks.is_empty(), "snapshot-free waits must not create checkpoints")

	for flags in [["--ticks", "1", "--physics", "1"], ["--ticks", "1", "--time", "0.01"], ["--physics", "1", "--time", "0.01"]]:
		var count := server.executions
		var response := await server.request(["clock"] + flags)
		_check(response.get("err", {}).get("code") == "bad_params", response)
		var async_result: Variant = await server.call_gdli_string_async("clock " + " ".join(flags))
		_check(server.is_err(async_result), async_result)
		_check(server.executions == count, "conflicting waits must reject before executing")
	for flags in ["--ticks 1", "--physics 1", "--time 0.01"]:
		var count := server.executions
		var result: Variant = server.call_gdli_string("clock " + flags + " --mark invalid")
		_check(server.is_err(result) and result.get("code") == "bad_params", result)
		_check(server.executions == count and server._marks.is_empty(), "synchronous waits must reject before executing or snapshotting")

	_check(not server.is_err(server.call_gdli_string("clock")), "ordinary synchronous calls must work")
	server.free()
	scene.free()
	if not failed:
		print("Passed snapshot-free wait checks")
	quit(1 if failed else 0)

func _check(condition: bool, context: Variant) -> void:
	if not condition:
		printerr("Unexpected wait result: ", context)
		failed = true
