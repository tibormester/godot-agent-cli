extends SceneTree

class WaitSubject extends Node2D:
	signal milestone(label: String, count: int)

	var ready_to_continue := false
	var label := "007"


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
	var scene := WaitSubject.new()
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
	await _test_conditions(server, scene)
	server.free()
	scene.free()
	if not failed:
		print("Passed snapshot-free wait checks")
	quit(1 if failed else 0)

func _test_conditions(server: WaitServer, scene: WaitSubject) -> void:
	server.register_commands(false)
	var reply := await server.request(["wait", "."])
	_check(reply.get("data", {}).get("met") == true, reply)

	var child := Node.new()
	child.name = "NextMenu"
	create_timer(0.02).timeout.connect(func() -> void: scene.add_child(child))
	reply = await server.request(["wait", "NextMenu", "--within", "1", "--diff", "--mark", "next"])
	_check(reply.get("data", {}).get("met") == true and reply.get("marked") == "next", reply)
	_check(reply.get("diff", {}).get("added", []).size() == 1, reply)

	create_timer(0.02).timeout.connect(func() -> void: scene.ready_to_continue = true)
	reply = await server.request(["wait", "--property", "ready_to_continue", "--equals", "true", "--within", "1"])
	_check(reply.get("data", {}).get("met") == true, reply)
	for value in ["007", "false", ""]:
		scene.label = value
		reply = await server.request(["wait", "--property", "label", "--equals", value, "--within", "0"])
		_check(reply.get("data", {}).get("met") == true, [value, reply])
	reply = await server.request(["wait", "--property", "position", "--equals", "Vector2(0, 0)", "--within", "0"])
	_check(reply.get("data", {}).get("met") == true, reply)

	create_timer(0.02).timeout.connect(func() -> void: scene.milestone.emit("checkpoint", 3))
	reply = await server.request(["wait", "--signal", "milestone", "--within", "1"])
	_check(reply.get("data", {}).get("met") == true, reply)
	reply = await server.request(["wait", "--signal", "milestone", "--within", "0.02"])
	_check(reply.get("data", {}).get("met") == false, reply)
	_check(scene.get_signal_connection_list("milestone").is_empty(), "signal waiter leaked a connection")

	reply = await server.request(["wait", "--until", "root.get_child_count() > 0 and is_instance_valid(target)"])
	_check(reply.get("data", {}).get("met") == true, reply)
	reply = await server.request(["wait", "--until", "gdli('node get .').name == str(root.name)"])
	_check(reply.get("data", {}).get("met") == true, reply)
	reply = await server.request(["wait", "--until", "false", "--within", "0.02"])
	_check(reply.get("data", {}).get("met") == false and reply.get("data", {}).get("waited_seconds", 0.0) >= 0.02, reply)

	for invalid in [
		[["wait", "--property", "ready_to_continue"], "bad_params"],
		[["wait", "--until", "true", "--signal", "milestone"], "bad_params"],
		[["wait", ".", "--within", "n/a"], "bad_params"],
		[["wait", ".", "--within", "61"], "bad_params"],
		[["wait", "--property", "missing", "--equals", "1"], "property_not_found"],
		[["wait", "--until", "root."], "invalid_condition"],
		[["wait", "--until", "root.get_child_count()"], "invalid_condition"],
		[["wait", "--signal", "missing"], "signal_not_found"],
	]:
		reply = await server.request(invalid[0])
		_check(reply.get("err", {}).get("code") == invalid[1], [invalid, reply])
	paused = true
	reply = await server.request(["wait", "--signal", "milestone", "--within", "0"])
	paused = false
	_check(reply.get("err", {}).get("code") == "game_paused", reply)


func _check(condition: bool, context: Variant) -> void:
	if not condition:
		printerr("Unexpected wait result: ", context)
		failed = true
