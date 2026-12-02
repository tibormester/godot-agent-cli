extends SceneTree
## Run with godot --headless --script tests/codec_round_trip.gd

const Codec := preload("res://addons/godot_agent_cli/core/codec.gd")

func _initialize() -> void:
	var basis := Basis(Vector3(1, 2, 3), Vector3(-4, 5, 6), Vector3(7, 8, 9))
	var values := [
		Vector2(-2, 3), Vector2i(1, 2), Vector3(1, 2, 3), Vector3i(1, 2, 3),
		Vector4(1, 2, 3, 4), Vector4i(1, 2, 3, 4), Color(1, 0.5, 0, 0.25),
		Rect2(1, 2, 3, 4), Rect2i(1, 2, 3, 4), Quaternion(1, 2, 3, 4), Plane(0, 1, 0, 5),
		Transform2D(Vector2(1, 2), Vector2(3, 4), Vector2(5, 6)), basis,
		Transform3D(basis, Vector3(10, -11, 12)), AABB(Vector3(1, 2, 3), Vector3(4, 5, 6)),
		NodePath("../player:scale:x"), NodePath(""), PackedByteArray([0, 128, 255]),
		{"path": [NodePath("player")]},
	]
	for value in values:
		var wire := JSON.stringify(Codec.to_json(value))
		var decoded: Variant = Codec.from_json(JSON.parse_string(wire))
		if typeof(decoded) != typeof(value) or decoded != value:
			printerr("Round trip failed for %s: %s -> %s" % [type_string(typeof(value)), wire, decoded])
			quit(1)
			return
	print("Passed %d codec round trips" % values.size())
	quit()
