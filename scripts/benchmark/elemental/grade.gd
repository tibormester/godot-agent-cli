extends SceneTree

var failures := 0


func _initialize() -> void:
	_grade.call_deferred()


func _grade() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 1:
		quit(2)
		return
	match args[0]:
		"character-diagonal": _character()
		"audio-crossfade": await _audio()
		"tutorial-controls": _tutorial()
		_:
			quit(2)
			return
	print("BENCHMARK_PASS" if failures == 0 else "BENCHMARK_FAIL")
	quit(0 if failures == 0 else 1)


func _character() -> void:
	var player: Node = load("res://src/scenes/Game/PlayerCharacter/PlayerCharacter.tscn").instantiate()
	root.add_child(player)
	player.set_physics_process(false)
	for side in ["Left", "Right"]:
		var carrier: Node2D = player.get_node(side + "Character")
		carrier.set_physics_process(false)
		var suffix: String = " " + side[0]
		var origin: Vector2 = carrier._origin.global_position
		carrier.global_position = origin
		Input.action_press("Right" + suffix)
		carrier.move(0.012, carrier._getInputVector())
		var straight: Vector2 = carrier.global_position - origin
		_check(straight.x > 0.0 and is_zero_approx(straight.y), "single-axis right movement for " + side)

		carrier.global_position = origin
		Input.action_press("Up" + suffix)
		carrier.move(0.012, carrier._getInputVector())
		var diagonal: Vector2 = carrier.global_position - origin
		_check(diagonal.x > 0.0 and diagonal.y < 0.0, "diagonal input steers both axes for " + side)
		_check(absf(diagonal.length() - straight.length()) < 0.01, "diagonal speed matches single-axis speed for " + side)

		Input.action_release("Up" + suffix)
		Input.action_press("Left" + suffix)
		_check(carrier._getInputVector().is_zero_approx(), "opposing directions cancel for " + side)
		Input.action_release("Left" + suffix)
		Input.action_release("Right" + suffix)


func _audio() -> void:
	var music: Node = root.get_node("AudioManager").music
	var ids: GDScript = load("res://src/util/ResourceIds.gd")
	var previous: AudioStreamPlayer = music.get_node("AudioStreamPlayer")
	var incoming: AudioStreamPlayer = music.get_node("AudioStreamPlayer2")
	var started: Tween = music.play(ids.MusicId.FireTheme, 0.1, 1.0)
	started.pause()
	started.custom_step(0.11)
	await process_frame
	var position := previous.get_playback_position()
	var original_volume := previous.volume_db
	var fades: Array[Tween] = music.crossFadeTo(ids.MusicId.WaterTheme, 0.4)
	_check(fades.size() == 2, "crossfade schedules both tracks")
	if fades.size() != 2 or fades[0] == null or fades[1] == null:
		return
	for fade in fades:
		fade.pause()
	_check(previous.stream != incoming.stream and incoming.playing, "incoming player starts the requested track")
	await process_frame
	if position > 0.5:
		_check(incoming.get_playback_position() >= position - 0.1, "incoming track preserves playback position")
	fades[0].custom_step(0.2)
	fades[1].custom_step(0.2)
	_check(previous.volume_db < original_volume, "outgoing track starts falling during the overlap")
	fades[0].custom_step(0.25)
	fades[1].custom_step(0.7)
	_check(previous.volume_db < -40.0, "outgoing track fades to silence")
	_check(incoming.volume_db > previous.volume_db + 20.0, "incoming track stays audible after the transition")


func _tutorial() -> void:
	var level: Node = load("res://src/scenes/Game/Levels/TutorialLevel1.tscn").instantiate()
	root.add_child(level)
	var hints: Node2D = level.get_node("Cutscenes/Intro/PlayerControlsDisplay")
	var carriers := level.get_node("PlayerCharacter")
	hints.Finish()
	var displays := hints.get_children()
	_check(displays.size() == 2, "tutorial creates two control hints")
	if displays.size() != 2:
		return
	_check(displays[0].get_node("Left").visible and not displays[0].get_node("Right").visible, "left carrier shows only its own controls")
	_check(displays[1].get_node("Right").visible and not displays[1].get_node("Left").visible, "right carrier shows only its own controls")
	hints._process(0.02)
	_check(displays[0].global_position.is_equal_approx(carriers.get_node("LeftCharacter").global_position), "left hint follows its carrier")
	_check(displays[1].global_position.is_equal_approx(carriers.get_node("RightCharacter").global_position), "right hint follows its carrier")
	for display in displays:
		display._process(0.05)
		_check(display.modulate.a > 0 and not display._fadingOut, "hints fade in and remain until the timeout")
	hints._process(hints.displayMaxDuration)
	for display in displays:
		_check(display._fadingOut, "hints begin fading out after their timeout")


func _check(condition: bool, label: String) -> void:
	if not condition:
		failures += 1
		printerr("FAIL: " + label)
