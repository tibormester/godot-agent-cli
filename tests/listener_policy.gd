extends Node
## Run listener_policy.tscn as a development scene or export it as the main scene.

func _ready() -> void:
	var server := get_node("/root/GodotAgentCli")
	if OS.has_feature("template"):
		if server._port() != 0 or not server.registry.list_meta().is_empty():
			_fail("The exported game initialized the GDLI server")
			return
		print("Export skipped GDLI startup")
		get_tree().quit()
		return

	var peer := StreamPeerTCP.new()
	if peer.connect_to_host("127.0.0.1", server._port()) != OK:
		_fail("Could not connect to the development listener")
		return
	var deadline := Time.get_ticks_msec() + 3000
	while peer.get_status() == StreamPeerTCP.STATUS_CONNECTING and Time.get_ticks_msec() < deadline:
		peer.poll()
		await get_tree().process_frame
	if peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		_fail("Development listener did not accept a loopback connection")
		return
	# A wildcard IPv4 listener also accepts connections on other loopback addresses.
	var other := StreamPeerTCP.new()
	if other.connect_to_host("127.0.0.2", server._port()) == OK:
		while other.get_status() == StreamPeerTCP.STATUS_CONNECTING and Time.get_ticks_msec() < deadline:
			other.poll()
			await get_tree().process_frame
		if other.get_status() == StreamPeerTCP.STATUS_CONNECTED:
			_fail("Development listener accepted a connection outside 127.0.0.1")
			return

	# Split the last byte of the request ID across two reads. The response must echo the exact ID.
	var prefix := '{"cmd":"ignore list","params":{},"id":"café'.to_utf8_buffer()
	peer.put_data(prefix.slice(0, -1))
	await get_tree().create_timer(0.1).timeout
	peer.put_data(prefix.slice(-1) + '"}\n'.to_utf8_buffer())
	var response := PackedByteArray()
	deadline = Time.get_ticks_msec() + 3000
	while not response.has(10) and Time.get_ticks_msec() < deadline:
		peer.poll()
		if peer.get_available_bytes() > 0:
			response.append_array(peer.get_data(peer.get_available_bytes())[1])
		await get_tree().process_frame
	var message: Variant = JSON.parse_string(response.get_string_from_utf8())
	if not (message is Dictionary and message.get("ok") == true and message.get("id") == "café"):
		_fail("Expected the loopback listener to echo the complete UTF-8 ID")
		return
	print("Development listener accepted the loopback request and preserved its UTF-8 ID")
	get_tree().quit()

func _fail(message: String) -> void:
	printerr(message)
	get_tree().quit(1)
