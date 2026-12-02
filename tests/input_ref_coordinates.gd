extends SceneTree
## Run with godot --headless --script tests/input_ref_coordinates.gd

const InputModule := preload("res://addons/godot_agent_cli/modules/input_mod.gd")
const ObserveModule := preload("res://addons/godot_agent_cli/modules/observe_mod.gd")

class SceneServer extends "res://addons/godot_agent_cli/core/server.gd":
	var scene: Node

	func target_root() -> Node:
		return scene

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	root.content_scale_mode = Window.CONTENT_SCALE_MODE_DISABLED
	root.content_scale_factor = 1.0
	root.canvas_transform = Transform2D(0, Vector2(100, 50))
	var world_node := Node2D.new()
	root.add_child(world_node)
	world_node.position = Vector2(10, 20)

	var layer := CanvasLayer.new()
	world_node.add_child(layer)
	layer.offset = Vector2(50, 20)
	var control := Control.new()
	layer.add_child(control)
	control.size = Vector2(40, 20)
	control.position = Vector2(10, 30)
	control.rotation = PI / 2

	var server := SceneServer.new()
	server.scene = world_node
	var input := InputModule.new()
	input.register_into(server)
	var observe := ObserveModule.new()
	observe.register_into(server)
	var refs := server.mint_refs([world_node, control])
	var local_presses: Array[Vector2] = []
	control.gui_input.connect(func(event: InputEvent):
		if event is InputEventMouseButton and event.pressed:
			local_presses.append(event.position))
	server.call_gdli_string("click --ref " + refs[1])
	Input.flush_buffered_events()
	var click: Dictionary = server.call_gdli_string("click --ref " + refs[0])
	var drag: Dictionary = server.call_gdli_string("drag --ref %s --ref2 %s" % refs)
	var inspected: Dictionary = server.call_gdli_string("inspect --ui --root " + refs[1])
	var rect: Array = inspected.get(".", {}).get("rect", [])
	var passed: bool = click.get("clicked") == [110.0, 70.0] and drag.get("from") == click.get("clicked")
	passed = passed and local_presses.size() == 1 and local_presses[0].is_equal_approx(control.size * 0.5)
	passed = passed and _at(drag.get("to", []), Vector2(50, 70))
	passed = passed and rect.size() == 4 and _at(rect, Vector2(40, 50)) and _at(rect.slice(2), Vector2(20, 40))
	# Doubling the window's stretch also doubles the pixel coordinates consumed by parse_input_event.
	root.content_scale_factor = 2.0
	passed = passed and server.screen_pos(refs[0]).is_equal_approx(Vector2(220, 140))
	if not passed:
		printerr("click=%s, drag=%s, GUI presses=%s, inspect rect=%s, stretched=%s" % [click, drag, local_presses, rect, server.screen_pos(refs[0])])
	else:
		print("Passed reference click, drag, and inspect coordinates")
	server.free()
	world_node.free()
	quit(0 if passed else 1)

func _at(coords: Array, expected: Vector2) -> bool:
	return coords.size() >= 2 and Vector2(coords[0], coords[1]).is_equal_approx(expected)
