extends RefCounted

const LEVELS := [
	ResourceIds.LevelId.Tutorial1, ResourceIds.LevelId.Tutorial2, ResourceIds.LevelId.Tutorial3,
	ResourceIds.LevelId.Tutorial4, ResourceIds.LevelId.Tutorial5, ResourceIds.LevelId.Tutorial6,
	ResourceIds.LevelId.Tutorial7, ResourceIds.LevelId.Tutorial8,
]
const TRACKS := {
	"fire": ResourceIds.MusicId.FireTheme, "wind": ResourceIds.MusicId.WindTheme,
	"water": ResourceIds.MusicId.WaterTheme, "menu": ResourceIds.MusicId.MainMenuTheme,
}
const DIRECTIONS := {
	"idle": [],
	"up": ["Up"], "down": ["Down"], "left": ["Left"], "right": ["Right"],
	"up-left": ["Up", "Left"], "up-right": ["Up", "Right"],
	"down-left": ["Down", "Left"], "down-right": ["Down", "Right"],
}
const ELEMENTS := {"fire": Types.Element.Fire, "water": Types.Element.Water}
const SIDES := {"left": Types.Zone.Left, "right": Types.Zone.Right}
const CARGO_SCENE := preload("res://src/scenes/Game/Components/Cargo/Cargo.tscn")
const WAIT_MS := 5000
const MAX_PLAY_TICKS := 600

var server
var _operation := ""
var _step_level: Level


func register_into(host) -> void:
	server = host
	server.registry.register("elemental", "elemental open", _open, {
		"target": "game", "async": true, "help": "Start or reset a tutorial and wait for playable controls.",
		"args": [
			{"name": "number", "type": "string", "required": true, "help": "Tutorial level, 1 through 8"},
			{"name": "--intro", "type": "bool", "help": "Load with the opening cutscene enabled"},
			{"name": "--step", "type": "bool", "help": "Pause between play commands for physics stepping"},
		],
	})
	server.registry.register("elemental", "elemental play", _play, {
		"target": "game", "async": true, "help": "Play consecutive input phases, for example 30:right/right 12:up-right/down+drop 20:idle/idle.",
		"args": [{"name": "phase", "type": "string", "variadic": true, "help": "ticks:left/right[+drop], up to 600 total ticks"}],
	})
	server.registry.register("elemental", "elemental state", _state, {
		"target": "game", "help": "Show play readiness, positions, cargo, and altar counts.",
		"args": [{"name": "--cargo", "type": "bool", "help": "Include individual crates and their world positions"}],
	})
	server.registry.register("elemental", "elemental setup", _setup, {
		"target": "game", "async": true, "help": "Place a crate, feed an altar, or start a track for a test.",
		"args": [
			{"name": "fixture", "type": "string", "required": true, "help": "cargo, altar, or music"},
			{"name": "value", "type": "string", "required": true, "help": "Cargo element, altar side, or track name"},
			{"name": "x", "type": "string", "help": "Cargo world x coordinate, paired with y"},
			{"name": "y", "type": "string", "help": "Cargo world y coordinate, paired with x"},
		],
	})


func _open(params: Dictionary) -> Variant:
	var requested := str(params.number)
	var number := requested.to_int()
	var intro: bool = params.get("intro", false)
	var step: bool = params.get("step", false)
	if intro and step:
		return server.err("bad_params", "Choose either --intro or --step")
	if not requested.is_valid_int() or number < 1 or number > LEVELS.size():
		return server.err("bad_params", "Choose tutorial level 1 through 8")
	if not _operation.is_empty():
		return server.err("game_busy", "Wait for elemental %s" % _operation)
	_operation = "open"
	var problem: Variant = await _change_level(number, intro, step)
	_operation = ""
	return _state({}) if problem == null else problem


func _change_level(number: int, intro: bool, step: bool) -> Variant:
	var tree: SceneTree = server.get_tree()
	var deadline := Time.get_ticks_msec() + WAIT_MS
	while TransitionManager.Transitioning or tree.current_scene == null or tree.current_scene.name == &"Main":
		if Time.get_ticks_msec() >= deadline:
			return server.err("transition_in_progress", "The current level transition did not finish")
		await tree.process_frame
	var problem: Variant = await _finish_cutscene(tree)
	if problem != null:
		return problem
	var game := tree.current_scene as Game
	if game != null and game._gameUI._pauseMenu._isOpen:
		AudioManager.music.disableLowPass()
	var previous := tree.current_scene.get_instance_id()
	_step_level = null
	# The scene and its HUD still initialize while paused. Step mode begins before the first gameplay tick.
	tree.paused = step
	if not intro:
		tree.node_added.connect(_suppress_intro)
	LevelManager.setTargetLevel(LEVELS[number - 1])
	AudioManager.music.stop()
	await TransitionManager.changeToScene(ResourceIds.SceneId.Game)
	deadline = Time.get_ticks_msec() + WAIT_MS
	while tree.current_scene == null or tree.current_scene.get_instance_id() == previous:
		if Time.get_ticks_msec() >= deadline:
			if not intro:
				tree.node_added.disconnect(_suppress_intro)
			if step:
				tree.paused = false
			return server.err("level_load_failed", "The requested level did not become active")
		await tree.process_frame
	if not intro:
		tree.node_added.disconnect(_suppress_intro)
	var level := _level()
	if step and level != null:
		_step_level = level
		level.tree_exiting.connect(_leave_step_level.bind(level), CONNECT_ONE_SHOT)
	await tree.process_frame
	# The native transition clears Transitioning before its fade-out finishes.
	while TransitionManager._colorRect.modulate.a > 0.0 and _level() == level:
		if Time.get_ticks_msec() >= deadline:
			return server.err("transition_in_progress", "The new level's fade did not finish")
		await tree.process_frame
	if intro and _has_opening_cutscene(level):
		while not CutsceneManager.Running and Time.get_ticks_msec() < deadline and _level() == level:
			await tree.process_frame
		if not CutsceneManager.Running or _level() != level:
			return server.err("level_not_ready", "The opening cutscene did not start")
	if step and _step_level == null:
		tree.paused = false
	var phase := _phase(level)
	if phase in ["ready", "step"] or (intro and phase == "cutscene"):
		return null
	return server.err("level_not_ready", "The new level is %s" % phase)


func _finish_cutscene(tree: SceneTree) -> Variant:
	var deadline := Time.get_ticks_msec() + WAIT_MS
	var game := tree.current_scene as Game
	# The HUD hides half a second before the cutscene sets Running and pauses the tree.
	while is_instance_valid(game) and not game._gameUI.visible and not CutsceneManager.Running:
		if Time.get_ticks_msec() >= deadline:
			return server.err("cutscene_in_progress", "The cutscene did not start")
		await tree.process_frame
	if not CutsceneManager.Running:
		return null
	CutsceneManager.QuitCutscene()
	var dialogue: DialogueDisplay = CutsceneManager.dialogueDisplay
	if is_instance_valid(dialogue) and dialogue.is_visible_in_tree():
		# Escape release is the game's normal dialogue skip. A press can also toggle the pause menu.
		var escape := InputEventKey.new()
		escape.keycode = KEY_ESCAPE
		Input.parse_input_event(escape)
		Input.flush_buffered_events()
	while CutsceneManager.Running:
		if Time.get_ticks_msec() >= deadline:
			return server.err("cutscene_in_progress", "The cutscene did not finish skipping")
		await tree.process_frame
	return null


func _has_opening_cutscene(level: Level) -> bool:
	if level != null:
		for node in level.find_children("*", "Node2D", true, false):
			if node is Cutscene and node.type == Cutscene.triggerType.TRIGGER_ON_READY:
				return true
	return false


func _leave_step_level(level: Level) -> void:
	if _step_level == level:
		_step_level = null
		server.get_tree().paused = false


func _suppress_intro(node: Node) -> void:
	var cutscene := node as Cutscene
	if cutscene != null and cutscene.type == Cutscene.triggerType.TRIGGER_ON_READY:
		cutscene.type = Cutscene.triggerType.TRIGGER_MANUALLY


func _state(params: Dictionary) -> Dictionary:
	var current: Node = server.get_tree().current_scene
	var result := {"scene": str(current.name) if current != null else "", "cutscene": CutsceneManager.Running,
		"transitioning": TransitionManager.Transitioning, "paused": server.get_tree().paused}
	var level := _level()
	result["phase"] = "loading" if _operation == "open" else _phase(level)
	if level == null:
		return result
	result["level"] = str(level.name)
	var cargoes := _cargo_in(level)
	result["cargo"] = cargoes.size()
	if params.get("cargo", false):
		result["crates"] = cargoes.map(_cargo_info)
	var platform := _platform(level)
	if platform != null:
		result["platform"] = _point(platform.global_position)
		result["door_angle"] = platform._currentAngle
		result["left"] = _point(platform._lplayer.global_position)
		result["right"] = _point(platform._rplayer.global_position)
		result["platform_angle"] = platform.global_rotation
	var altars := {}
	for altar in _altars(level):
		altars[str(SIDES.find_key(altar.zone))] = {
			"count": altar._amount, "limit": altar.limit, "needs": _element_name(altar.neededElement),
		}
	result["altars"] = altars
	return result


func _phase(level: Level) -> String:
	var tree: SceneTree = server.get_tree()
	if TransitionManager.Transitioning or tree.current_scene == null:
		return "transition"
	if level == null or _level() != level:
		return "menu" if level == null else "level_changed"
	var game := tree.current_scene as Game
	if CutsceneManager.Running or not game._gameUI.visible:
		return "cutscene"
	if game._gameUI._pauseMenu._isOpen or (tree.paused and level != _step_level):
		return "paused"
	var platform := _platform(level)
	if platform == null:
		return "no_platform"
	if not platform._lplayer.is_physics_processing() or not platform._rplayer.is_physics_processing():
		return "finished"
	return "step" if tree.paused else "ready"


func _level() -> Level:
	var game := server.get_tree().current_scene as Game
	return game.CurrentLevel if game != null else null


func _platform(level: Level) -> Platform:
	return level.get_node_or_null("PlayerCharacter/Platform") as Platform if level != null else null


func _play(params: Dictionary) -> Variant:
	var phases: Array[Dictionary] = []
	var total := 0
	for token in params.get("phase", []):
		var parts := str(token).to_lower().split(":", true, 1)
		if parts.size() != 2 or not parts[0].is_valid_int():
			return server.err("bad_params", "Expected ticks:left/right[+drop], got '%s'" % token)
		var ticks := int(parts[0])
		if ticks < 1 or ticks > MAX_PLAY_TICKS - total:
			return server.err("bad_params", "Use positive durations and at most %d total ticks" % MAX_PLAY_TICKS)
		var drop := parts[1].ends_with("+drop")
		var directions := parts[1].trim_suffix("+drop").split("/")
		if directions.size() != 2 or not DIRECTIONS.has(directions[0]) or not DIRECTIONS.has(directions[1]):
			return server.err("bad_params", "Choose idle, a cardinal direction, or a diagonal for each carrier in '%s'" % token)
		var actions := _carrier_actions(directions[0], directions[1])
		if drop:
			actions.append(&"Drop")
		phases.append({"ticks": ticks, "actions": actions})
		total += ticks
	if phases.is_empty():
		return server.err("bad_params", "Supply at least one phase, such as 12:up-right/down+drop")
	return await _run_inputs(phases, total)


func _carrier_actions(left: String, right: String) -> Array[StringName]:
	var actions: Array[StringName] = []
	for axis in DIRECTIONS[left]:
		actions.append(StringName(axis + " L"))
	for axis in DIRECTIONS[right]:
		actions.append(StringName(axis + " R"))
	return actions


func _run_inputs(phases: Array[Dictionary], total: int) -> Variant:
	if not _operation.is_empty():
		return server.err("game_busy", "Wait for elemental %s" % _operation)
	var level := _level()
	if level == null:
		return server.err("no_level", "Run elemental open first")
	var phase := _phase(level)
	if phase == "no_platform":
		return server.err("no_platform", "This level has no carrier platform")
	if phase not in ["ready", "step"]:
		return server.err("game_busy", "Gameplay is %s" % phase)
	var stepping := phase == "step"
	var platform := _platform(level)
	_operation = "play"
	var tree: SceneTree = server.get_tree()
	await tree.physics_frame
	phase = _phase(level) if is_instance_valid(level) else "level_changed"
	if phase != ("step" if stepping else "ready"):
		_operation = ""
		return server.err("movement_interrupted", "Gameplay became %s before the sequence" % phase)
	if stepping:
		tree.paused = false
	var held: Array[StringName] = []
	var elapsed := 0
	for input_phase in phases:
		_set_actions(held, input_phase.actions)
		for tick in range(input_phase.ticks):
			await tree.physics_frame
			elapsed += 1
			phase = _phase(level) if is_instance_valid(level) else "level_changed"
			if phase != "ready":
				break
		if phase != "ready":
			break
	_set_actions(held, [])
	if stepping and phase in ["ready", "finished"]:
		tree.paused = true
	_operation = ""
	if not is_instance_valid(platform) or elapsed < total or phase in ["transition", "level_changed"]:
		return server.err("movement_interrupted", "Gameplay became %s after %d/%d ticks" % [phase, elapsed, total])
	var state := _state({})
	state["ticks"] = elapsed
	return state


func _set_actions(held: Array[StringName], actions: Array[StringName]) -> void:
	for action in held.duplicate():
		if action not in actions:
			Input.action_release(action)
			held.erase(action)
	for action in actions:
		if not Input.is_action_pressed(action):
			Input.action_press(action)
			if action not in held:
				held.append(action)


func _setup(params: Dictionary) -> Variant:
	if not _operation.is_empty():
		return server.err("game_busy", "Wait for elemental %s" % _operation)
	var fixture: String = params.fixture.to_lower()
	var value: String = params.value.to_lower()
	if fixture != "cargo" and (params.has("x") or params.has("y")):
		return server.err("bad_params", "Only cargo takes world coordinates")
	match fixture:
		"cargo":
			return _spawn_cargo(value, params.get("x"), params.get("y"))
		"altar":
			_operation = "setup"
			var result: Variant = await _deliver_cargo(value)
			_operation = ""
			return result
		"music":
			if not TRACKS.has(value):
				return server.err("bad_params", "Choose fire, wind, water, or menu")
			AudioManager.music.play(TRACKS[value])
			return {"track": value}
	return server.err("bad_params", "Choose cargo, altar, or music")


func _spawn_cargo(element: String, x: Variant, y: Variant) -> Variant:
	var level := _level()
	if level == null:
		return server.err("no_level", "Run elemental open first")
	if not ELEMENTS.has(element):
		return server.err("bad_params", "Choose fire or water")
	if (x == null) != (y == null):
		return server.err("bad_params", "Provide both world coordinates or omit both")
	var point: Vector2
	if x == null:
		var platform := _platform(level)
		if platform == null:
			return server.err("no_platform", "Provide world coordinates for a level without a platform")
		point = platform.global_position + Vector2(0, -55).rotated(platform.rotation)
	else:
		var world_x := str(x)
		var world_y := str(y)
		if not world_x.is_valid_float() or not world_y.is_valid_float():
			return server.err("bad_params", "World coordinates must be numbers")
		point = Vector2(world_x.to_float(), world_y.to_float())
	if not point.is_finite():
		return server.err("bad_params", "World coordinates must be finite")
	return _cargo_info(_make_cargo(level, ELEMENTS[element], point))


func _make_cargo(level: Level, element: Types.Element, point: Vector2) -> Cargo:
	var cargo := CARGO_SCENE.instantiate() as Cargo
	cargo.setElement(element)
	cargo.position = level.to_local(point)
	level.add_child(cargo, true)
	return cargo


func _deliver_cargo(side: String) -> Variant:
	if not SIDES.has(side):
		return server.err("bad_params", "Choose left or right")
	var level := _level()
	if level == null:
		return server.err("no_level", "Run elemental open first")
	if _phase(level) != "ready":
		return server.err("game_busy", "An altar needs live play to collect cargo")
	for zone in _altars(level):
		if zone.zone != SIDES[side] or zone._isDisabled:
			continue
		var shapes := zone.find_children("*", "CollisionShape2D", true, false)
		if shapes.is_empty():
			return server.err("no_collection_shape", "The altar has no collision shape")
		var shape := shapes[0] as CollisionShape2D
		var before := zone._amount
		_make_cargo(level, zone.neededElement, shape.global_position)
		var tree: SceneTree = server.get_tree()
		for frame in range(120):
			await tree.physics_frame
			if not is_instance_valid(zone) or tree.paused or TransitionManager.Transitioning:
				break
			if zone._amount > before:
				return {"side": side, "amount": zone._amount, "element": _element_name(zone.neededElement)}
		return server.err("delivery_unconfirmed", "The altar did not collect the crate before gameplay changed or 120 frames elapsed")
	return server.err("no_altar", "This level has no active altar on that side")


func _altars(level: Level) -> Array[CollectionZone]:
	var altars: Array[CollectionZone] = []
	for node in level.find_children("*", "Area2D", true, false):
		if node is CollectionZone:
			altars.append(node)
	return altars


func _cargo_in(level: Level) -> Array[Node]:
	return server.get_tree().get_nodes_in_group("Cargo").filter(
		func(node: Node) -> bool: return node is Cargo and level.is_ancestor_of(node))


func _cargo_info(cargo: Cargo) -> Dictionary:
	return {"path": str(cargo.get_path()), "element": _element_name(cargo.getElement()),
		"position": _point(cargo.global_position), "collecting": cargo._beingDestroyed}


func _element_name(element: Types.Element) -> String:
	return str(ELEMENTS.find_key(element))


func _point(value: Vector2) -> Dictionary:
	return {"x": value.x, "y": value.y}
