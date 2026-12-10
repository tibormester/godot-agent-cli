extends RefCounted
## Wait for live game state while the server continues handling other commands.

const Registry := preload("res://addons/godot_agent_cli/core/registry.gd")


class ExpressionContext extends RefCounted:
	var server

	func gdli(command: String) -> Variant:
		return server.call_gdli_string(command)


static func run(server, params: Dictionary) -> Variant:
	if server.is_editor():
		return Registry.err("game_only", "Wait observes the running game. Use --game.")
	var within := str(params.get("within", 5))
	if not within.is_valid_float() or float(within) < 0.0 or float(within) > 60.0:
		return Registry.err("bad_params", "--within must be a number of seconds from 0 to 60")
	var modes := int(params.has("signal")) + int(params.has("property")) + int(params.has("until"))
	if modes > 1 or params.has("equals") != params.has("property"):
		return Registry.err("bad_params", "Choose one of --signal, --property with --equals, or --until. Pass only a node path to wait for it to exist.")
	var path := str(params.get("node", ""))
	if path.is_empty() and modes == 0:
		return Registry.err("bad_params", "Pass a node path, --signal, --property with --equals, or --until. See gdli help wait.")
	if path.is_empty():
		path = "."

	var details := {"condition": "node", "node": path}
	var watch: Dictionary
	if params.has("signal"):
		details.merge({"condition": "signal", "signal": params["signal"]}, true)
		watch = _watch_signal(server, path, str(params["signal"]))
	elif params.has("property"):
		details.merge({"condition": "property", "property": params["property"]}, true)
		watch = _watch_property(server, path, str(params["property"]), params["equals"])
	elif params.has("until"):
		details["condition"] = "expression"
		watch = _watch_expression(server, path, str(params["until"]))
	else:
		watch = {"check": func() -> bool: return server.resolve_node(path) != null}
	if Registry.is_err(watch):
		return watch

	var check: Callable = watch["check"]
	var started := Time.get_ticks_msec()
	var deadline := started + roundi(float(within) * 1000.0)
	var result: Variant = check.call()
	while result is bool and not result and Time.get_ticks_msec() < deadline:
		await server.get_tree().process_frame
		result = check.call()
	if watch.has("cleanup"):
		(watch["cleanup"] as Callable).call()
	if Registry.is_err(result):
		return result
	details["met"] = result
	details["waited_seconds"] = (Time.get_ticks_msec() - started) / 1000.0
	return details


static func _get_node(server, path: String) -> Variant:
	var node: Node = server.resolve_node(path)
	if node == null:
		return Registry.err("not_found", "Node %s was not found. Use gdli inspect --game to get a path or a fresh @ref." % path)
	return node


static func _watch_signal(server, path: String, signal_name: String) -> Dictionary:
	if server.get_tree().paused:
		return Registry.err("game_paused", "The game is paused. Resume it before waiting for a gameplay signal.")
	var target: Variant = _get_node(server, path)
	if Registry.is_err(target):
		return target
	var node: Node = target
	if not node.has_signal(signal_name):
		return Registry.err("signal_not_found", "%s has no signal '%s'. Check its script or use gdli class info for built-in signals." % [path, signal_name])
	var arity := 0
	for info in node.get_signal_list():
		if info["name"] == signal_name:
			arity = info["args"].size()
			break
	var fired: Array[bool] = [false]
	var on_signal := func() -> void: fired[0] = true
	var listener := on_signal.unbind(arity) if arity > 0 else on_signal
	var error := node.connect(signal_name, listener, Object.CONNECT_ONE_SHOT)
	if error != OK:
		return Registry.err("handler_error", "Could not subscribe to %s on %s: %s" % [signal_name, path, error_string(error)])
	return {
		"check": func() -> Variant:
			if not fired[0] and not is_instance_valid(node):
				return Registry.err("not_found", "%s was freed before '%s' was emitted. Re-inspect the game for its replacement." % [path, signal_name])
			return fired[0],
		"cleanup": func() -> void:
			if is_instance_valid(node) and node.is_connected(signal_name, listener):
				node.disconnect(signal_name, listener),
	}


static func _watch_property(server, path: String, property: String, raw: Variant) -> Dictionary:
	var target: Variant = _get_node(server, path)
	if Registry.is_err(target):
		return target
	var node: Node = target
	if property.is_empty() or not (property in node):
		return Registry.err("property_not_found", "%s has no property '%s'. Use gdli node get to list its properties." % [path, property])
	var current: Variant = node.get(property)
	var expected: Variant = _decode_expected(server, current, raw)
	if current != null and not _can_compare(current, expected):
		return Registry.err("bad_params", "--equals must be a %s for %s.%s. See gdli help wait for value examples." % [type_string(typeof(current)), path, property])
	return {"check": func() -> Variant:
		if not is_instance_valid(node):
			return Registry.err("not_found", "%s was freed while waiting for '%s'. Re-inspect the game for its replacement." % [path, property])
		var actual: Variant = node.get(property)
		return _can_compare(actual, expected) and actual == expected,
	}


static func _decode_expected(server, current: Variant, raw: Variant) -> Variant:
	# For text properties, keep a literal string such as "false" or "007" as text.
	if (current is String or current is StringName) and raw is String:
		var encoded: Variant = JSON.parse_string(raw) if raw.begins_with('"') else null
		var decoded: String = encoded if encoded is String else raw
		return StringName(decoded) if current is StringName else decoded
	return server.from_json(raw)


static func _can_compare(first: Variant, second: Variant) -> bool:
	return typeof(first) == typeof(second) or ((first is int or first is float) and (second is int or second is float))


static func _watch_expression(server, path: String, source: String) -> Dictionary:
	var expression := Expression.new()
	if source.strip_edges().is_empty() or expression.parse(source, ["root", "target"]) != OK:
		return Registry.err("invalid_condition", "--until needs a short GDScript expression returning true or false. %s" % expression.get_error_text())
	var context := ExpressionContext.new()
	context.server = server
	return {"check": func() -> Variant:
		var value: Variant = expression.execute([server.target_root(), server.resolve_node(path)], context, false)
		if expression.has_execute_failed():
			return Registry.err("invalid_condition", "Could not evaluate --until: " + expression.get_error_text())
		if not value is bool:
			return Registry.err("invalid_condition", "--until must return true or false. Compare the value explicitly, for example: root.get_child_count() > 0")
		return value,
	}
