extends SceneTree

class DragObserver extends Node:
	var events := []
	var shift_drag_distance := Vector2.ZERO

	func _input(event: InputEvent) -> void:
		if event is InputEventMouseMotion:
			events.append(["move", event.button_mask, event.get_modifiers_mask()])
			if event.button_mask & MOUSE_BUTTON_MASK_LEFT and event.shift_pressed:
				shift_drag_distance += event.relative
		elif event is InputEventMouseButton:
			events.append(["press" if event.pressed else "release", event.button_mask, event.get_modifiers_mask()])

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	root.content_scale_mode = Window.CONTENT_SCALE_MODE_DISABLED
	root.content_scale_factor = 1.0
	var observer := DragObserver.new()
	root.add_child(observer)
	Input.flush_buffered_events()
	observer.events.clear()
	var server := root.get_node("GodotAgentCli")
	server.call_gdli_string("drag 10 20 110 20 --mods '[\"shift\"]'")
	Input.flush_buffered_events()
	var left := MOUSE_BUTTON_MASK_LEFT
	var shift := KEY_MASK_SHIFT
	var expected := [["move", 0, shift], ["press", left, shift], ["move", left, shift], ["release", 0, shift]]
	if observer.events != expected or not observer.shift_drag_distance.is_equal_approx(Vector2(100, 0)):
		printerr("Shift-drag delivered %s and moved %s" % [observer.events, observer.shift_drag_distance])
		quit(1)
		return

	observer.events.clear()
	server.call_gdli_string("drag 10 20 20 30 --button right --mods '[\"ctrl\",\"alt\",\"meta\"]' --hold")
	Input.flush_buffered_events()
	server.call_gdli_string("release 20 30 --button right")
	server.call_gdli_string("hover 30 40")
	Input.flush_buffered_events()
	var right := MOUSE_BUTTON_MASK_RIGHT
	var mods := KEY_MASK_CTRL | KEY_MASK_ALT | KEY_MASK_META
	expected = [["move", 0, mods], ["press", right, mods], ["move", right, mods],
		["move", right, 0], ["release", 0, 0], ["move", 0, 0]]
	if observer.events != expected:
		printerr("Held right drag and release delivered %s" % [observer.events])
		quit(1)
		return
	print("Passed drag event masks, modifiers, and distance")
	quit()
