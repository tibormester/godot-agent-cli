extends SceneTree

const NodeModule := preload("res://addons/godot_agent_cli/modules/node_mod.gd")

class SceneServer extends "res://addons/godot_agent_cli/core/server.gd":
	var scene: Node
	var reply: Dictionary

	func target_root() -> Node:
		return scene

	func _send(_client: Dictionary, response: Dictionary) -> void:
		reply = response

	func request(tokens: Array) -> Dictionary:
		reply = {}
		await _handle({}, JSON.stringify({"id": "test", "cmd": "__gdli_run", "params": {"tokens": tokens}}))
		return reply

class TestNode extends Node2D:
	var optional_value: Variant

var failed := false

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	var scene := TestNode.new()
	root.add_child(scene)
	var server := SceneServer.new()
	server.scene = scene
	var module := NodeModule.new()
	module.register_into(server)

	# Exercise the real dispatcher with a handler that failed to produce its declared result.
	server.registry.register("test", "no result", func(_p): return null, {"result_type": TYPE_DICTIONARY})
	var missing := await server.request(["no", "result"])
	_check(missing.get("ok") == false and missing.get("err", {}).get("code") == "handler_error", missing)
	_check(server.is_err(server.call_gdli_string("no result")), "synchronous bridge")
	_check(server.is_err(await server.call_gdli_string_async("no result")), "asynchronous bridge")

	var reply := await server.request(["node", "add", ".", "Node2D", "--name", "Good", "--props", '{"position":{"__t":"Vector2","v":[3,4]}}'])
	var child := scene.get_node_or_null("Good") as Node2D
	_check(reply.get("ok") == true and reply.get("data", {}).get("path") == "Good", reply)
	_check(child != null and child.owner == scene and child.position == Vector2(3, 4), reply)

	for tokens in [
		["node", "add", ".", "Image"],
		["node", "add", ".", "Node", "--props", "[]"],
		["node", "add", ".", "Node2D", "--props", '{"visible":false,"nonexistent_property":123}'],
		["node", "set", ".", "nonexistent_property", "123"],
		["node", "set", ".", "get_name", "123"],
		["node", "set", "Good", "position", "123"],
		["node", "reparent", "Good", "Good"],
		["node", "reparent", ".", "Good"],
		["node", "attach", "Good", "res://tests/listener_policy.tscn"],
		["node", "attach", "Good", "res://tests/node_operations.gd"],
		["node", "call", "Good", "set_position"],
		["node", "call", "Good", "set_position", "--args", "[123]"],
		["node", "call", "Good", "hide", "--args", "{}"],
	]:
		reply = await server.request(tokens)
		_check(reply.get("ok") == false and reply.get("err", {}).get("code") == "bad_params", [tokens, reply])
	_check(scene.get_child_count() == 1 and child != null and child.position == Vector2(3, 4), [scene.get_child_count(), child.position if child else null])

	reply = await server.request(["node", "set", ".", "optional_value", "12"])
	_check(reply.get("ok") == true and scene.optional_value == 12, reply)
	reply = await server.request(["node", "set", ".", "optional_value", "null"])
	_check(reply.get("ok") == true and scene.optional_value == null, reply)
	reply = await server.request(["node", "call", "Good", "hide"])
	_check(reply.get("ok") == true and reply.has("data") and reply.data == null and child != null and not child.visible, reply)
	reply = await server.request(["node", "call", "Good", "add_to_group", "--args", '["group"]'])
	_check(reply.get("ok") == true and child != null and child.is_in_group("group"), reply)
	reply = await server.request(["node", "call", "Good", "call", "--args", '["get_class"]'])
	_check(reply.get("ok") == true and reply.get("data") == "Node2D", reply)

	reply = await server.request(["node", "add", ".", "Node", "--name", "Parent"])
	_check(reply.get("ok") == true, reply)
	reply = await server.request(["node", "reparent", "Good", "Parent"])
	_check(reply.get("ok") == true and scene.get_node_or_null("Parent/Good") == child, reply)
	reply = await server.request(["node", "attach", "Parent", "res://tests/listener_policy.gd"])
	_check(reply.get("ok") == true and scene.get_node("Parent").get_script() != null, reply)
	reply = await server.request(["node", "detach", "Parent"])
	_check(reply.get("ok") == true and scene.get_node("Parent").get_script() == null, reply)
	reply = await server.request(["node", "remove", "Parent"])
	_check(reply.get("ok") == true and scene.get_child_count() == 0, reply)

	server.free()
	scene.free()
	if not failed:
		print("Passed node operation protocol checks")
	quit(1 if failed else 0)

func _check(condition: bool, context: Variant) -> void:
	if not condition:
		printerr("Unexpected node operation result: ", context)
		failed = true
