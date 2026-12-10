extends SceneTree
## Headless fallback for GDLI check. The sentinel contains the shared check result.

const Check := preload("res://addons/godot_agent_cli/core/check_lib.gd")

func _initialize() -> void:
	var result := Check.run()
	print("GDLI_CHECK_RESULT:" + JSON.stringify(result))
	quit(1 if not result["failures"].is_empty() else 0)
