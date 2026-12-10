extends RefCounted
## node module — generic node CRUD + method calls, all through the codec. Paths relative to the
## scene root; @eN refs accepted anywhere a path is.

var s

func register_into(server) -> void:
	s = server
	var path_arg := {"name": "path", "type": "string", "required": true, "default": "", "help": "node path or @ref"}
	s.registry.register("node", "node get", _node_get, {
		"result_type": TYPE_DICTIONARY,
		"help": "Read one node's properties, script path, groups, and child names. Find its path or @ref with inspect. Use --grep to keep only relevant properties.",
		"examples": [". --grep '^(position|visible)$'"],
		"target": "auto",
		"args": [path_arg,
			{"name": "--grep", "type": "string", "required": false, "default": "", "help": "regex over property names"}],
	})
	s.registry.register("node", "node set", _node_set, {
		"result_type": TYPE_DICTIONARY,
		"help": "Set one property on a live node and read it back. Use --game for a runtime change or --editor for an edit in the open scene.",
		"examples": ["--game Label text 'Hello'", "--editor Sprite2D position 'Vector2(20,30)'"],
		"target": "auto",
		"args": [path_arg,
			{"name": "property", "type": "string", "required": true, "default": "", "help": "property name"},
			{"name": "value", "type": "string", "required": true, "default": "", "help": "value (json tag or expression)"}],
	})
	s.registry.register("node", "node add", _add, {
		"result_type": TYPE_DICTIONARY,
		"help": "instantiate a class under a parent; owner set to the scene so it persists on save.",
		"target": "auto",
		"args": [
			{"name": "parent", "type": "string", "required": true, "default": "", "help": "parent path or @ref"},
			{"name": "type", "type": "string", "required": true, "default": "", "help": "class name"},
			{"name": "--name", "type": "string", "required": false, "default": "", "help": "node name"},
			{"name": "--props", "type": "json", "required": false, "default": {}, "help": "initial properties"}],
	})
	s.registry.register("node", "node remove", _remove, {
		"result_type": TYPE_DICTIONARY,
		"help": "remove + free a node.", "target": "auto", "args": [path_arg],
	})
	s.registry.register("node", "node reparent", _reparent, {
		"result_type": TYPE_DICTIONARY,
		"help": "move a node under a new parent.", "target": "auto",
		"args": [path_arg, {"name": "new_parent", "type": "string", "required": true, "default": "", "help": "new parent path or @ref"}],
	})
	s.registry.register("node", "node call", _call, {
		"help": "Run a method on a live node and return its result. Use --args for a JSON array of arguments or --diff to see changes.",
		"examples": [". get_child_count"],
		"target": "auto",
		"args": [path_arg,
			{"name": "method", "type": "string", "required": true, "default": "", "help": "method name"},
			{"name": "--args", "type": "json", "required": false, "default": [], "help": "argument array"}],
	})
	s.registry.register("node", "node attach", _attach, {
		"result_type": TYPE_DICTIONARY,
		"help": "attach a script resource to a node.", "target": "auto",
		"args": [path_arg, {"name": "script", "type": "string", "required": true, "default": "", "help": "res:// script path"}],
	})
	s.registry.register("node", "node detach", _detach, {
		"result_type": TYPE_DICTIONARY,
		"help": "remove a node's script.", "target": "auto", "args": [path_arg],
	})

func _node_get(p: Dictionary) -> Variant:
	var node = s.resolve_node(str(p.get("path", "")))
	if node == null:
		return s.err("not_found", "Node %s was not found. Run gdli inspect in the same instance for paths and fresh @refs." % str(p.get("path", "")))
	var props := {}
	for prop in node.get_property_list():
		var usage: int = prop["usage"]
		if usage & PROPERTY_USAGE_CATEGORY or usage & PROPERTY_USAGE_GROUP or usage & PROPERTY_USAGE_SUBGROUP:
			continue
		if not (usage & PROPERTY_USAGE_STORAGE or usage & PROPERTY_USAGE_EDITOR):
			continue
		props[str(prop["name"])] = s.to_json(node.get(prop["name"]))

	var grep := str(p.get("grep", ""))
	if not grep.is_empty():
		var re := RegEx.new()
		if re.compile(grep) == OK:
			var filtered := {}
			for k in props:
				if re.search(k) != null:
					filtered[k] = props[k]
			props = filtered

	var groups := []
	for g in node.get_groups():
		groups.append(str(g))
	var children := []
	for c in node.get_children():
		children.append(str(c.name))
	var data := {"name": str(node.name), "type": node.get_class(), "path": s.rel_path(node),
		"properties": props, "groups": groups, "children": children}
	var scr = node.get_script()
	if scr != null and scr.resource_path != "":
		data["script"] = scr.resource_path
	return data

func _node_set(p: Dictionary) -> Variant:
	var node = s.resolve_node(str(p.get("path", "")))
	if node == null:
		return s.err("not_found", "Node %s was not found. Run gdli inspect in the same instance for paths and fresh @refs." % str(p.get("path", "")))
	var prop := str(p.get("property", ""))
	if prop.is_empty():
		return s.err("bad_params", "missing property")
	if not p.has("value"):
		return s.err("bad_params", "missing value")
	var failure := _set_property(node, prop, p["value"])
	if not failure.is_empty():
		return failure
	_mark_scene_edited(node)
	return {"path": s.rel_path(node), "property": prop, "value": s.to_json(node.get(prop))}

func _mark_scene_edited(node: Node) -> void:
	if not s.is_editor():
		return
	var root: Node = s.target_root()
	if root != null and (node == root or root.is_ancestor_of(node)):
		var editor: Object = s.editor_interface()
		if editor != null and editor.has_method("mark_scene_as_unsaved"):
			editor.mark_scene_as_unsaved()

func _set_property(node: Node, prop: String, raw: Variant) -> Dictionary:
	for info in node.get_property_list():
		if info.name != prop or info.usage & (PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP):
			continue
		if info.usage & PROPERTY_USAGE_READ_ONLY:
			return s.err("bad_params", "read-only property: " + prop)
		var value: Variant = s.from_json(raw)
		if not _accepts_value(info, value):
			return s.err("bad_params", "%s expects %s" % [prop, type_string(info.type)])
		var result := ClassDB.class_set_property(node, prop, value)
		if result == ERR_UNAVAILABLE:
			# Script and dynamic properties are only registered on the instance.
			if _assign_instance_property(node, prop, value):
				return {}
		elif result == OK:
			return {}
		return s.err("bad_params", "cannot set property: " + prop)
	return s.err("bad_params", "Property %s was not found. Run gdli node get on the same node to list its properties." % prop)

func _assign_instance_property(node: Node, prop: String, value: Variant) -> bool:
	# Object.set silently ignores an invalid assignment. Indexed assignment reaches
	# the success return only when the instance accepts the write.
	node[prop] = value
	return true

func _accepts_value(info: Dictionary, value: Variant) -> bool:
	var type: int = info.type
	if type == TYPE_NIL:
		return true # A Variant parameter or property.
	if type == TYPE_OBJECT:
		var cls := str(info.class_name)
		return value == null or (value is Object and (not ClassDB.class_exists(cls) or value.is_class(cls)))
	if typeof(value) == type:
		return true
	# A typed array uses the engine's strict Variant conversions before the setter
	# or method is invoked (for example, int to float or String to NodePath).
	return not Array([value], type, &"", null).is_empty()

func _add(p: Dictionary) -> Variant:
	var parent = s.resolve_node(str(p.get("parent", "")))
	if parent == null:
		return s.err("not_found", "parent not found: " + str(p.get("parent", "")))
	var type := str(p.get("type", ""))
	if not ClassDB.class_exists(type):
		return s.err("bad_params", "unknown class: " + type)
	if not ClassDB.is_parent_class(type, "Node"):
		return s.err("bad_params", "class does not inherit Node: " + type)
	if not ClassDB.can_instantiate(type):
		return s.err("bad_params", "cannot instantiate: " + type)
	var props: Variant = p.get("props", {})
	if not props is Dictionary:
		return s.err("bad_params", "props must be an object")
	var node: Node = ClassDB.instantiate(type)
	if node == null:
		return s.err("handler_error", "could not instantiate: " + type)
	if str(p.get("name", "")) != "":
		node.name = str(p["name"])
	for k in props:
		var failure := _set_property(node, str(k), props[k])
		if not failure.is_empty():
			node.free()
			return failure
	parent.add_child(node)
	if node.get_parent() != parent:
		node.free()
		return s.err("handler_error", "could not add child to parent")
	var root = s.target_root()
	if root != null and root.is_ancestor_of(node):
		node.owner = root
	_mark_scene_edited(node)
	return {"path": s.rel_path(node), "type": type, "name": str(node.name)}

func _remove(p: Dictionary) -> Variant:
	var node = s.resolve_node(str(p.get("path", "")))
	if node == null:
		return s.err("not_found", "Node %s was not found. Run gdli inspect in the same instance for paths and fresh @refs." % str(p.get("path", "")))
	var rel = s.rel_path(node)
	var name := str(node.name)
	var parent: Node = node.get_parent()
	if parent == null:
		return s.err("bad_params", "node has no parent")
	parent.remove_child(node)
	if node.get_parent() != null:
		return s.err("handler_error", "could not remove node from parent")
	node.queue_free()
	_mark_scene_edited(parent)
	return {"removed": rel, "name": name}

func _reparent(p: Dictionary) -> Variant:
	var node = s.resolve_node(str(p.get("path", "")))
	if node == null:
		return s.err("not_found", "Node %s was not found. Run gdli inspect in the same instance for paths and fresh @refs." % str(p.get("path", "")))
	var np = s.resolve_node(str(p.get("new_parent", "")))
	if np == null:
		return s.err("not_found", "new parent not found: " + str(p.get("new_parent", "")))
	if node.get_parent() == null or node == np or node.is_ancestor_of(np):
		return s.err("bad_params", "cannot reparent node under " + str(p.get("new_parent", "")))
	node.reparent(np)
	if node.get_parent() != np:
		return s.err("handler_error", "could not reparent node")
	_mark_scene_edited(np)
	return {"path": s.rel_path(node), "name": str(node.name)}

func _call(p: Dictionary) -> Variant:
	var node = s.resolve_node(str(p.get("path", "")))
	if node == null:
		return s.err("not_found", "Node %s was not found. Run gdli inspect in the same instance for paths and fresh @refs." % str(p.get("path", "")))
	var method := str(p.get("method", ""))
	if not node.has_method(method):
		return s.err("bad_params", "method not found: " + method)
	var raw_args: Variant = p.get("args", [])
	if not raw_args is Array:
		return s.err("bad_params", "args must be an array")
	var args := []
	for a in raw_args:
		args.append(s.from_json(a))
	for info in node.get_method_list():
		if info.name != method:
			continue
		var declared: Array = info.args
		for i in mini(args.size(), declared.size()):
			if not _accepts_value(declared[i], args[i]):
				return s.err("bad_params", "%s argument %d expects %s" % [method, i + 1, type_string(declared[i].type)])
		break
	# Expression exposes the engine's call error separately from the return value.
	# Bind the inputs as data so the expression is identical for every method.
	var invocation := Expression.new()
	invocation.parse("method.call()", PackedStringArray(["method"]))
	var result: Variant = invocation.execute([Callable(node, method).bindv(args)], null, false)
	if invocation.has_execute_failed():
		return s.err("bad_params", "could not call %s with the supplied arguments" % method)
	return s.to_json(result)

func _attach(p: Dictionary) -> Variant:
	var node = s.resolve_node(str(p.get("path", "")))
	if node == null:
		return s.err("not_found", "Node %s was not found. Run gdli inspect in the same instance for paths and fresh @refs." % str(p.get("path", "")))
	var sp := str(p.get("script", ""))
	var scr := load(sp) as Script
	if scr == null:
		return s.err("bad_params", "cannot load script: " + sp)
	if not node.is_class(scr.get_instance_base_type()):
		return s.err("bad_params", "%s requires %s" % [sp, scr.get_instance_base_type()])
	node.set_script(scr)
	if node.get_script() != scr:
		return s.err("handler_error", "could not attach script: " + sp)
	_mark_scene_edited(node)
	return {"path": s.rel_path(node), "script": sp}

func _detach(p: Dictionary) -> Variant:
	var node = s.resolve_node(str(p.get("path", "")))
	if node == null:
		return s.err("not_found", "Node %s was not found. Run gdli inspect in the same instance for paths and fresh @refs." % str(p.get("path", "")))
	node.set_script(null)
	if node.get_script() != null:
		return s.err("handler_error", "could not detach script")
	_mark_scene_edited(node)
	return {"path": s.rel_path(node)}
