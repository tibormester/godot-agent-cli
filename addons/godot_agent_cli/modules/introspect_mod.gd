extends RefCounted
## Inspect the API Godot exposes for native and project classes.

const Check := preload("res://addons/godot_agent_cli/core/check_lib.gd")

var s

func register_into(server) -> void:
	s = server
	s.registry.register("introspect", "class list", _list, {
		"help": "List instantiable native classes; narrow by name or base class. Use class info to inspect an API.",
		"target": "auto",
		"args": [
			{"name": "filter", "type": "string", "required": false, "default": "", "help": "name substring"},
			{"name": "--base", "type": "string", "required": false, "default": "", "help": "must derive from"},
		],
	})
	s.registry.register("introspect", "class info", _info, {
		"help": "Show a native Godot or project class_name API: inheritance, properties, methods, signals, and constants.",
		"target": "auto",
		"args": [
			{"name": "class", "type": "string", "required": true, "help": "case-sensitive native or project class_name"},
			{"name": "--filter", "type": "string", "required": false, "default": "", "help": "case-insensitive substring of member names, e.g. velocity"},
		],
	})

func _list(p: Dictionary) -> Variant:
	var filter := str(p.get("filter", "")).to_lower()
	var base := str(p.get("base", ""))
	var out := []
	for cls in ClassDB.get_class_list():
		if not ClassDB.can_instantiate(cls):
			continue
		if not base.is_empty() and not ClassDB.is_parent_class(cls, base):
			continue
		if not filter.is_empty() and not str(cls).to_lower().contains(filter):
			continue
		out.append(str(cls))
	out.sort()
	return out


func _info(p: Dictionary) -> Variant:
	var cls := str(p.get("class", ""))
	var filter := str(p.get("filter", "")).to_lower()
	if ClassDB.class_exists(cls):
		return _native_info(cls, filter)
	var classes := ProjectSettings.get_global_class_list()
	var script_path := _script_path(cls, classes)
	if script_path.is_empty():
		var similar := PackedStringArray()
		for candidate in classes:
			var name := str(candidate["class"])
			if name.to_lower().contains(cls.to_lower()):
				similar.append(name)
		var hint := "Run class list for native names or rescan the project in Godot for new class_name declarations."
		if not similar.is_empty():
			hint = "Matching project classes: " + ", ".join(similar)
		return s.err("bad_params", "Unknown class '%s'. %s" % [cls, hint])
	var script := ResourceLoader.load(script_path, "Script", ResourceLoader.CACHE_MODE_IGNORE) as Script
	if script == null or script.get_instance_base_type().is_empty():
		return s.err("script_error", "Could not load %s at %s. Run gdli check for script diagnostics." % [cls, script_path])
	if script.has_method("get_global_name") and str(script.call("get_global_name")) != cls:
		return s.err("script_error", "%s no longer declares class_name %s. Rescan the project in Godot." % [script_path, cls])
	return _script_info(cls, script, filter)


func _script_path(cls: String, classes: Array[Dictionary]) -> String:
	for candidate in classes:
		if str(candidate["class"]) == cls and FileAccess.file_exists(str(candidate["path"])):
			return str(candidate["path"])
	# A running game may predate a newly created class. Read declaration names
	# from disk for discovery and let Godot load and validate the selected script.
	var declaration := RegEx.create_from_string("(?m)^class_name[ \t]+([A-Za-z_][A-Za-z0-9_]*)\\b")
	for file: String in Check.script_files("res://"):
		for found in declaration.search_all(FileAccess.get_file_as_string(file)):
			if found.get_string(1) == cls:
				return file
	return ""


func _native_info(cls: String, filter: String) -> Dictionary:
	var inheritance := _native_parents(str(ClassDB.get_parent_class(cls)))
	var constants := {}
	var enums := {}
	for enum_name in ClassDB.class_get_enum_list(cls, true):
		var values := {}
		for member in ClassDB.class_get_enum_constants(cls, enum_name, true):
			if _matches(str(enum_name), filter) or _matches(str(member), filter):
				values[str(member)] = ClassDB.class_get_integer_constant(cls, member)
		if not values.is_empty():
			enums[str(enum_name)] = values
	for member in ClassDB.class_get_integer_constant_list(cls, true):
		if ClassDB.class_get_integer_constant_enum(cls, member, true).is_empty() and _matches(str(member), filter):
			constants[str(member)] = ClassDB.class_get_integer_constant(cls, member)
	var result := _api(cls, inheritance, ClassDB.can_instantiate(cls), filter,
		ClassDB.class_get_property_list(cls), ClassDB.class_get_method_list(cls), ClassDB.class_get_signal_list(cls))
	result.merge({"constants": constants, "enums": enums})
	return result


func _script_info(cls: String, script: Script, filter: String) -> Dictionary:
	var inheritance: Array[String] = []
	var constants := _script_constants(script, filter)
	var parent := script.get_base_script()
	while parent != null:
		var parent_name := str(parent.call("get_global_name")) if parent.has_method("get_global_name") else ""
		inheritance.append(parent.resource_path if parent_name.is_empty() else parent_name)
		constants.merge(_script_constants(parent, filter))
		parent = parent.get_base_script()
	inheritance.append_array(_native_parents(str(script.get_instance_base_type())))
	var result := _api(cls, inheritance, script.can_instantiate(), filter,
		script.get_script_property_list(), script.get_script_method_list(), script.get_script_signal_list())
	for prop: Dictionary in result["properties"]:
		var value: Variant = script.get_property_default_value(prop["name"])
		# Godot only reports defaults here when it has them available.
		if value != null:
			prop["default"] = s.to_json(value)
	result.merge({"script": script.resource_path, "constants": constants})
	return result


func _native_parents(base: String) -> Array[String]:
	var inheritance: Array[String] = []
	while not base.is_empty():
		inheritance.append(base)
		base = str(ClassDB.get_parent_class(base))
	return inheritance


func _script_constants(script: Script, filter: String) -> Dictionary:
	var constants := {}
	var raw := script.get_script_constant_map()
	for name: String in raw:
		if _matches(name, filter):
			constants[name] = s.to_json(raw[name])
	return constants


func _api(cls: String, inheritance: Array[String], can_instantiate: bool, filter: String,
		properties: Array[Dictionary], methods: Array[Dictionary], signals: Array[Dictionary]) -> Dictionary:
	var props := []
	for prop in properties:
		var usage: int = prop["usage"]
		if usage & (PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP):
			continue
		if usage & (PROPERTY_USAGE_STORAGE | PROPERTY_USAGE_EDITOR | PROPERTY_USAGE_SCRIPT_VARIABLE) and _matches(prop["name"], filter):
			props.append(_typed_name(prop))
	var method_details := []
	for method in methods:
		if _matches(method["name"], filter):
			var details := _signature(method)
			var return_value: Dictionary = method["return"]
			var return_type := _typed_name(return_value)
			return_type.erase("name")
			if return_value["type"] == TYPE_NIL and not (int(return_value.get("usage", 0)) & PROPERTY_USAGE_NIL_IS_VARIANT):
				return_type["type"] = "void"
			details["returns"] = return_type
			method_details.append(details)
	var signal_names := []
	var signal_details := []
	for info in signals:
		if _matches(info["name"], filter):
			signal_names.append(info["name"])
			signal_details.append(_signature(info))
	return {
		"class": cls,
		"parent": inheritance[0] if not inheritance.is_empty() else "",
		"inheritance": inheritance,
		"can_instantiate": can_instantiate,
		"properties": props,
		"methods": method_details,
		"signals": signal_names,
		"signal_details": signal_details,
	}


func _typed_name(info: Dictionary) -> Dictionary:
	var result := {"name": info.get("name", ""), "type": type_string(info["type"])}
	var specific_type := str(info.get("class_name", ""))
	if not specific_type.is_empty():
		result["class_name"] = specific_type
	if info["type"] == TYPE_NIL and int(info.get("usage", 0)) & PROPERTY_USAGE_NIL_IS_VARIANT:
		result["type"] = "Variant"
	return result


func _signature(info: Dictionary) -> Dictionary:
	var args := []
	var definitions: Array = info.get("args", [])
	var defaults: Array = info.get("default_args", [])
	var required := definitions.size() - defaults.size()
	for index in definitions.size():
		var arg := _typed_name(definitions[index])
		if index >= required:
			arg["default"] = s.to_json(defaults[index - required])
		args.append(arg)
	return {"name": info["name"], "args": args}


func _matches(value: String, filter: String) -> bool:
	return filter.is_empty() or value.to_lower().contains(filter)
