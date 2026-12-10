extends SceneTree

var failures := 0
var surface: SubViewport
const SIZES := [Vector2i(1280, 720), Vector2i(800, 600), Vector2i(736, 576)]


func _initialize() -> void:
	_grade.call_deferred()


func _grade() -> void:
	var args := OS.get_cmdline_user_args()
	surface = SubViewport.new()
	surface.process_mode = Node.PROCESS_MODE_ALWAYS
	surface.size = SIZES[0]
	root.add_child(surface)
	match args[0]:
		"pause-menu-resize": await _pause_menu()
		"tutorial-hint-placement": await _tutorial_hints()
		"level-selector-compact": await _selector()
		"evidence": _evidence(args[1], args[2])
		_:
			quit(2)
			return
	print("BENCHMARK_PASS" if failures == 0 else "BENCHMARK_FAIL")
	quit(0 if failures == 0 else 1)


func _pause_menu() -> void:
	var menu: Control = load("res://src/scenes/UI/GameUI/PauseMenu/PauseMenu.tscn").instantiate()
	surface.add_child(menu)
	menu.hide()
	await process_frame
	await process_frame
	menu.changeOpenState()
	await create_timer(1.0).timeout
	_check(paused and menu.visible, "pause opens and suspends the game")
	var sliders := menu.find_children("*", "HSlider", true, false)
	_check(sliders.size() == 2, "pause preserves both volume sliders")
	if sliders.size() != 2:
		return
	for i in range(SIZES.size()):
		surface.size = SIZES[i]
		await process_frame
		await process_frame
		if i > 0:
			menu.changeOpenState()
			await create_timer(0.4).timeout
			_check(not paused and not menu.visible, "closing pause restores gameplay")
			menu.changeOpenState()
			await create_timer(1.0).timeout
		var modal := menu.get_node("%Modal") as Control
		var bounds := modal.get_global_rect()
		var viewport := Rect2(Vector2.ZERO, Vector2(SIZES[i]))
		_check(bounds.get_center().distance_to(viewport.get_center()) <= 4.0 and viewport.encloses(bounds),
			"pause modal is centered at " + str(SIZES[i]))
		var music := sliders[0] as HSlider
		var sfx := sliders[1] as HSlider
		_check(bounds.encloses(music.get_global_rect()) and bounds.encloses(sfx.get_global_rect()) and
			viewport.encloses(music.get_global_rect()) and viewport.encloses(sfx.get_global_rect()) and
			not music.get_global_rect().intersects(sfx.get_global_rect()), "pause sliders stay inside the modal at " + str(SIZES[i]))
		if i == 1:
			for slider in [music, sfx]:
				slider.set_value_no_signal(0.0)
				_click(slider.get_global_rect().get_center())
				_check(slider.value > 0.1, "pause slider responds to pointer input")
	menu.changeOpenState()
	await create_timer(0.4).timeout
	_check(not paused and not menu.visible, "pause closes after the last resize")


func _selector() -> void:
	var menu: Control = load("res://src/scenes/UI/MainMenu/LevelSelector/LevelSelector.tscn").instantiate()
	surface.add_child(menu)
	menu.hide()
	await process_frame
	menu.changeOpenState()
	await create_timer(0.4).timeout
	var labels := ["Hello World!", "Fatal Memory...", "Get all the Cores!", "Stack it Up", "Dont Dig Deeper",
		"Windy Day", "Mother Nature's Wrath", "The Last Stand"]
	for size in SIZES:
		surface.size = size
		await process_frame
		await process_frame
		var viewport := Rect2(Vector2.ZERO, Vector2(size))
		var used: Array[Rect2] = []
		for i in range(1, 9):
			var button := menu.find_child("Tutorial" + str(i), true, false) as Button
			_check(button != null and button.is_visible_in_tree() and not button.disabled, "selector preserves tutorial " + str(i))
			if button == null:
				continue
			var bounds := button.get_global_rect()
			_check(button.text.strip_edges() == labels[i - 1] and viewport.encloses(bounds) and
				not used.any(func(rect: Rect2) -> bool: return rect.intersects(bounds)),
				"selector buttons fit without overlap at " + str(size))
			used.append(bounds)
	surface.size = SIZES[0]
	await process_frame
	await process_frame
	var levels := root.get_node("LevelManager")
	var transitions := root.get_node("TransitionManager")
	for i in range(1, 9):
		var button := menu.find_child("Tutorial" + str(i), true, false) as Button
		if button == null:
			continue
		_click(button.get_global_rect().get_center())
		var target := levels.getTargetLevel() as PackedScene
		_check(target != null and target.resource_path.ends_with("TutorialLevel%d.tscn" % i) and transitions.Transitioning,
			"selector buttons open their own tutorials (" + str(i) + ")")


func _tutorial_hints() -> void:
	var level: Node2D = load("res://src/scenes/Game/Levels/TutorialLevel1.tscn").instantiate()
	surface.add_child(level)
	level.process_mode = Node.PROCESS_MODE_DISABLED
	var overlay := level.get_node("Cutscenes/Intro/PlayerControlsDisplay")
	var carriers := [level.get_node("PlayerCharacter/LeftCharacter"), level.get_node("PlayerCharacter/RightCharacter")]
	overlay.Finish()
	overlay.set_process(false)
	var displays := overlay.get_children()
	_check(displays.size() == 2, "tutorial creates two overlays")
	if displays.size() != 2:
		return
	for i in range(2):
		_check(displays[i].get_node("Left").visible == (i == 0) and displays[i].get_node("Right").visible == (i == 1),
			"each carrier has its own keyboard layout")
		displays[i]._process(0.05)
		_check(displays[i].modulate.a > 0.0, "tutorial overlays fade in")
	var camera := surface.get_camera_2d()
	if camera != null:
		camera.enabled = false
	for i in range(SIZES.size()):
		surface.size = SIZES[i]
		var canvas := Transform2D(0.0, Vector2.ONE * (1.0 + i * 0.2), 0.0, Vector2(60 * i, -50 * i))
		surface.canvas_transform = canvas
		var inverse := canvas.affine_inverse()
		var bounds := Rect2(Vector2.ZERO, Vector2(SIZES[i]))
		for side in range(2):
			var x := 8.0 if (side + i) % 2 == 0 else bounds.size.x - 8.0
			carriers[side].global_position = inverse * Vector2(x, 90 + i * 55)
		overlay._process(0.05)
		for side in range(2):
			var display := displays[side] as Node2D
			var own: Vector2 = canvas * carriers[side].global_position
			var other: Vector2 = canvas * carriers[1 - side].global_position
			var center := canvas * display.global_position
			_check(center.distance_to(own) < center.distance_to(other) and center.y < own.y + 1.0,
				"each hint stays near and above its carrier as the camera moves")
			for sprite in display.find_children("*", "Sprite2D", true, false):
				if sprite.is_visible_in_tree():
					var painted: Rect2 = (canvas * sprite.global_transform) * sprite.get_rect()
					_check(bounds.grow(0.5).encloses(painted), "hint sprites stay within the viewport")
	overlay._process(overlay.displayMaxDuration)
	for display in displays:
		var alpha: float = display.modulate.a
		display._process(0.15)
		_check(display.modulate.a < alpha, "tutorial overlays fade out after timing out")


func _click(point: Vector2) -> void:
	for pressed in [true, false]:
		var event := InputEventMouseButton.new()
		event.position = point
		event.global_position = point
		event.button_index = MOUSE_BUTTON_LEFT
		event.pressed = pressed
		surface.push_input(event, true)


func _evidence(before: String, after: String) -> void:
	var pictures: Array[Image] = []
	var original_size := Vector2i.ZERO
	for path in [before, after]:
		var picture := Image.load_from_file(path)
		_check(picture != null and picture.get_width() >= 480 and picture.get_height() >= 360, "readable gameplay screenshot")
		if picture == null:
			return
		if original_size == Vector2i.ZERO:
			original_size = picture.get_size()
		else:
			_check(original_size == picture.get_size(), "before and after screenshots have the same dimensions")
		picture.resize(32, 32)
		picture.convert(Image.FORMAT_RGB8)
		var pixels: Dictionary = {}
		for y in range(32):
			for x in range(32):
				pixels[picture.get_pixel(x, y)] = true
		_check(pixels.size() >= 16, "screenshot contains a rendered scene")
		pictures.append(picture)
	_check(pictures[0].get_data() != pictures[1].get_data(), "before and after screenshots show different frames")


func _check(condition: bool, label: String) -> void:
	if not condition:
		failures += 1
		printerr("FAIL: " + label)
