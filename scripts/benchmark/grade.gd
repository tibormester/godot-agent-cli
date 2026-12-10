extends SceneTree

var failures := 0


func _initialize() -> void:
	_grade.call_deferred()


func _grade() -> void:
	var arguments := OS.get_cmdline_user_args()
	var scene := load("res://arena/main.tscn") as PackedScene
	if scene == null or arguments.size() != 1:
		quit(2)
		return
	var game := scene.instantiate()
	root.add_child(game)
	await process_frame
	# Setups belong to the test so the starting scene stays useful for manual reproduction.
	game.reset_demo_state()
	if arguments[0] == "inventory-rejection":
		await _inventory_rejection(game)
	elif arguments[0] == "wave-loot":
		await _wave_loot(game)
	else:
		quit(2)
		return
	print("BENCHMARK_PASS" if failures == 0 else "BENCHMARK_FAIL")
	quit(0 if failures == 0 else 1)


func _inventory_rejection(game: Node) -> void:
	var inventory: Variant = game.inventory_controller
	game.tutorial_spawn_loot()
	var coin := game.get_node("Arena/Loot/Loot1") as Node2D
	var gem := game.get_node("Arena/Loot/Loot2") as Node2D
	_check(inventory.try_start_drag(coin.global_position), "pick up the coin")
	inventory.drop_dragged_loot(_slot(game, 0))
	await process_frame
	_check(inventory.try_start_drag(gem.global_position), "pick up the gem")
	inventory.drop_dragged_loot(_slot(game, 1))
	await process_frame
	_check(inventory.inventory[0] == {"type": "coin", "count": 1}, "coin fixture")
	_check(inventory.inventory[1] == {"type": "gem", "count": 1}, "gem fixture")

	_drag_between_slots(game, 0, 1)
	await process_frame
	_check(inventory.inventory[0] == {"type": "coin", "count": 1}, "rejected drop restores the source coin")
	_check(inventory.inventory[1] == {"type": "gem", "count": 1}, "rejected drop preserves the target gem")
	_check(game.loot_root.get_child_count() == 0, "rejected drop leaves no loot on the ground")
	# Rebuild the source so a failed rejection does not mask the valid-transfer check.
	game.reset_demo_state()
	game.tutorial_spawn_loot()
	coin = game.get_node("Arena/Loot/Loot1") as Node2D
	_check(inventory.try_start_drag(coin.global_position), "pick up a new coin")
	inventory.drop_dragged_loot(_slot(game, 0))
	await process_frame
	_drag_between_slots(game, 0, 2)
	await process_frame
	_check(inventory.inventory[0] == {"type": "", "count": 0}, "valid drop empties its source")
	_check(inventory.inventory[2] == {"type": "coin", "count": 1}, "valid drop fills its destination")
	# Dropping on the arena itself is intentional and should still take the item out.
	var ground := Vector2(640, 250)
	_check(inventory.try_start_drag(_slot(game, 2)), "grab a coin to drop on the ground")
	inventory.update_pending_inventory_drag(ground)
	inventory.update_dragged_loot(ground)
	inventory.drop_dragged_loot(ground)
	await process_frame
	_check(inventory.inventory[2] == {"type": "", "count": 0}, "ground drop empties its source")
	_check(game.loot_root.get_child_count() == 2, "ground drop returns the coin to the arena")


func _wave_loot(game: Node) -> void:
	game.tutorial_spawn_loot()
	game.arena_controller.finish_wave()
	var drops: Array[Node] = game.loot_root.get_children()
	_check(drops.size() == 2 and game.wave_popup.visible, "wave transition fixture")
	game.next_wave_button.pressed.emit()
	await process_frame
	_check(game.loot_root.get_children() == drops, "next wave preserves the existing loot")
	_check(game.arena_controller.wave == 2, "the wave advances exactly once")
	_check(game.enemies_root.get_child_count() == 4, "the next wave spawns four enemies")
	_check(not game.wave_popup.visible, "starting the wave closes the dialog")
	if game.loot_root.get_child_count() == 2:
		var loot := drops[0] as Node2D
		_check(game.inventory_controller.try_start_drag(loot.global_position), "the preserved coin can be picked up")
		game.inventory_controller.drop_dragged_loot(_slot(game, 0))
		await process_frame
		_check(game.inventory_controller.inventory[0] == {"type": "coin", "count": 1}, "the preserved coin reaches inventory")


func _slot(game: Node, index: int) -> Vector2:
	return game.slot_buttons[index].get_global_rect().get_center()


func _drag_between_slots(game: Node, source: int, destination: int) -> void:
	var inventory: Variant = game.inventory_controller
	_check(inventory.try_start_drag(_slot(game, source)), "grab existing inventory item")
	inventory.update_pending_inventory_drag(_slot(game, destination))
	inventory.drop_dragged_loot(_slot(game, destination))


func _check(condition: bool, label: String) -> void:
	if not condition:
		failures += 1
		printerr("FAIL: " + label)
