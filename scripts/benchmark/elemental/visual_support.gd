extends Node

@onready var _case_id := FileAccess.get_file_as_string("res://benchmark_support/case.txt").strip_edges()
var _preview_scene_id := 0


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS


func _input(event: InputEvent) -> void:
	if not event is InputEventKey or not event.pressed or event.echo:
		return
	match event.keycode if event.keycode else event.physical_keycode:
		KEY_F5:
			if _case_id == "tutorial-hint-placement":
				_stage_tutorial()
		KEY_F6: get_window().size = Vector2i(1280, 720)
		KEY_F7: get_window().size = Vector2i(800, 600)
		KEY_F8: _capture("before")
		KEY_F9: _capture("after")


func _stage_tutorial() -> void:
	var game := get_tree().current_scene as Game
	if game == null or game.CurrentLevel.name != &"TutorialLevel1" or CutsceneManager.Running:
		print("Visual replay: load Tutorial 1 and finish or skip the intro before F5.")
		return
	var level := game.CurrentLevel
	var intro := level.get_node("Cutscenes/Intro") as Cutscene
	# Rebuild the same hint state on later replays after the timed overlays disappear.
	var hints := intro.get_node_or_null("PlayerControlsDisplay")
	if hints == null:
		hints = Node2D.new()
		hints.name = "PlayerControlsDisplay"
		hints.set_script(load("res://src/scenes/Game/CutScenes/Tutorial1Scripts/TutorialCutsceneDisplayControls.gd"))
		hints.set("controlsDisplay", load("res://src/scenes/Game/CutScenes/Tutorial1Scripts/ControlDisplay.tscn"))
		hints.set("tutorialCutsceneManager", intro.get_parent())
		intro.add_child(hints)
	var camera := game.Camera
	var host := camera.get_node_or_null("PhantomCameraHost")
	if host != null:
		host.process_mode = Node.PROCESS_MODE_DISABLED
	camera.position_smoothing_enabled = false
	camera.force_update_scroll()
	var viewport := get_viewport()
	var size := viewport.get_visible_rect().size
	var inverse := viewport.get_canvas_transform().affine_inverse()
	var left := level.get_node("PlayerCharacter/LeftCharacter") as Node2D
	var right := level.get_node("PlayerCharacter/RightCharacter") as Node2D
	left.set_physics_process(false)
	right.set_physics_process(false)
	left.global_position = inverse * Vector2(8, size.y * 0.6)
	right.global_position = inverse * Vector2(size.x - 8, size.y * 0.6)
	if hints.get_child_count() == 0:
		hints.Finish()
	hints.set("_displayTime", 0.0)
	_preview_scene_id = game.get_instance_id()
	print("Visual replay: carriers placed near opposite sides of the viewport.")


func _capture(label: String) -> void:
	if DisplayServer.get_name() == "headless":
		return
	await RenderingServer.frame_post_draw
	if not _evidence_state_visible():
		print("Visual replay: open the affected interface and wait for it to finish appearing before capturing.")
		return
	var folder := ProjectSettings.globalize_path("res://benchmark-evidence")
	DirAccess.make_dir_recursive_absolute(folder)
	var image := get_viewport().get_texture().get_image()
	var file := folder.path_join(label + ".png")
	if image != null and image.save_png(file) == OK:
		print("Visual replay: saved " + file)


func _evidence_state_visible() -> bool:
	var scene := get_tree().current_scene
	if scene == null:
		return false
	match _case_id:
		"level-selector-compact":
			var selector := scene.get_node_or_null("%LevelSelector") as Control
			return selector != null and selector.is_visible_in_tree() and selector.modulate.a >= 0.99
		"pause-menu-resize":
			var menu := scene.find_child("PauseMenu", true, false) as Control
			return menu != null and menu.is_visible_in_tree() and get_tree().paused
		"tutorial-hint-placement":
			return scene.get_instance_id() == _preview_scene_id
	return false
