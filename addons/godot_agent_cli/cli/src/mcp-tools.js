const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const cli = path.join(__dirname, '../bin/gdli.js');
const string = description => ({ type: 'string', description });
const boolean = description => ({ type: 'boolean', description });
const integer = (description, minimum) => ({ type: 'integer', description, minimum });
const choice = (description, values) => ({ type: 'string', description, enum: values });

const target = choice('Select the running game or the edited scene. Omit to use GDLI session routing.', ['game', 'editor']);
const diff = boolean('Return added, removed and changed scene entries instead of the usual result.');
const ticks = integer('Idle frames to wait after the input before returning or collecting a diff.', 0);

const tools = [
  tool('gdli_status', 'Check the configured Godot project, named GDLI session, and whether the game and editor are connected. Call this first.', {},
    () => ['status'], { readOnlyHint: true }),
  tool('gdli_launch', 'Start or reuse a game or editor in the GDLI session. If a game is already running, stop it before launching a different scene.', {
    target, scene: string('Game scene path, such as res://levels/arena.tscn. Omit to launch the project main scene.'),
    headless: boolean('Run without a window. Screenshot capture needs a windowed Godot instance.'),
  }, args => ['launch', select(args.target), ...option('--scene', args.scene), args.headless && '--headless']),
  tool('gdli_stop', 'Stop a GDLI-managed game or editor in this session.', {
    target: { ...target, description: 'Instance to stop.' },
  }, args => ['kill', select(args.target)], { destructiveHint: true }, ['target']),
  tool('gdli_inspect', 'Inspect the live scene. Use visible_ui to find controls and their references. Use root and depth to limit the result, or gdli_node_get for properties of one node.', {
    target, root: string('Subtree path or @ref from this instance.'), depth: integer('Levels below the root. Defaults to 2 here.', 0),
    visible_ui: boolean('Include visible Control nodes and their screen rectangles.'),
    full: boolean('Read all stored properties instead of the default short list.'), diff,
    baseline: string('Compare against this named checkpoint from the same instance.'),
    mark: string('Save the current scene as a named checkpoint on this instance.'),
  }, args => ['inspect', select(args.target), ...option('--root', args.root), '--depth', String(args.depth ?? 2),
    args.visible_ui && '--ui', args.full && '--full', ...diffArgs(args), ...option('--mark', args.mark)]),
  tool('gdli_node_get', 'Read a single node by scene path or @ref. To find a node first, use gdli_inspect. Supply a property filter to keep the reply short.', {
    target, node: string('Scene-relative path, . for the root, or an @ref.'), property_filter: string('Regular expression over property names.'),
  }, args => ['node', 'get', select(args.target), literal(args.node), ...option('--grep', args.property_filter)],
  { readOnlyHint: true }, ['node']),
  tool('gdli_click', 'Click the center of a game control by @ref or path from gdli_inspect. Alternatively provide x and y. By default returns the changes after one idle frame.', {
    ref: string('Game control @ref or node path.'),
    x: { type: 'number', description: 'Window x coordinate when no ref is given.' },
    y: { type: 'number', description: 'Window y coordinate when no ref is given.' },
    button: choice('Mouse button, defaults to left.', ['left', 'right', 'middle']), diff, ticks,
  }, args => {
    const byRef = args.ref !== undefined;
    if ((byRef && (args.x !== undefined || args.y !== undefined)) ||
        (!byRef && (args.x === undefined || args.y === undefined))) {
      throw new Error('Provide either ref or both x and y.');
    }
    const where = byRef ? option('--ref', args.ref) : [String(args.x), String(args.y)];
    return ['click', '--game', ...where, ...option('--button', args.button), ...inputResult(args)];
  }),
  tool('gdli_key', 'Send a named key to the running game. Defaults to a press and release, then returns the changes after one idle frame.', {
    key: string('Godot key name, such as Space, Escape, or Enter.'),
    state: choice('Press and release, hold, or release a held key.', ['tap', 'hold', 'release']),
    diff, ticks,
  }, args => ['key', '--game', literal(args.key), inputState(args), ...inputResult(args)], {}, ['key']),
  tool('gdli_action', 'Send an action configured in Godot Input Map. Defaults to a press and release, then returns the changes after one idle frame.', {
    action: string('Project Input Map action name.'),
    state: choice('Press and release, hold, or release a held action.', ['tap', 'hold', 'release']),
    diff, ticks,
  }, args => ['act', '--game', literal(args.action), inputState(args), ...inputResult(args)], {}, ['action']),
  tool('gdli_wait', 'Wait in the running game for a node, the next emission of a signal, a property value, or a GDScript condition. Returns met and time waited. A timeout returns met=false.', {
    node: string('Scene-relative node path or @ref. Defaults to the current scene root for signal, property, and expression waits.'),
    signal: string('Signal on the selected node. Waits for the next emission.'),
    property: string('Property on the selected node. Supply equals too.'),
    equals: { description: 'JSON value expected for property. Supply a tagged GDLI value for a vector or another Godot-specific type.' },
    until: string('A short GDScript boolean expression evaluated repeatedly. Use root for the scene root and target for the selected node.'),
    within: { type: 'number', minimum: 0, maximum: 60, description: 'Deadline in seconds, defaults to 5. Use 0 to check once.' },
    diff: boolean('Include scene changes alongside the wait result.'),
  }, args => {
    if ([args.signal, args.property, args.until].filter(value => value !== undefined).length > 1 ||
        (args.property !== undefined) !== (args.equals !== undefined)) {
      throw new Error('Choose one of signal, property with equals, or until. Supply node alone to wait for its existence.');
    }
    return ['wait', '--game', args.node && literal(args.node),
      ...option('--signal', args.signal), ...option('--property', args.property),
      ...option('--equals', args.equals === undefined ? undefined : JSON.stringify(args.equals)),
      ...option('--until', args.until), ...option('--within', args.within),
      ...(args.diff ? ['--diff', '--data'] : [])];
  }),
  tool('gdli_screenshot', 'Return an image of the running game or editor viewport. Use a windowed Godot instance. The response includes the image and pixel dimensions.', {
    target,
  }, args => ['screenshot', select(args.target), '--format', 'png'], { readOnlyHint: true }),
  tool('gdli_check', 'Compile-check project scripts with Godot and return failing files and compiler diagnostics with file, line, and message. Use after changing GDScript.', {
    target,
  }, args => ['check', select(args.target)], { readOnlyHint: true }),
  tool('gdli_class_info', 'Look up a built-in Godot class or project class_name and its properties, methods, and signals.', {
    target, class_name: string('Built-in class, such as Control, or a class_name declared by the project.'),
    filter: string('Return members whose names contain this substring.'),
  }, args => ['class', 'info', select(args.target), literal(args.class_name), ...option('--filter', args.filter)],
  { readOnlyHint: true }, ['class_name']),
  tool('gdli_logs', 'Read recent stdout and stderr from a GDLI-launched Godot instance. Useful after a launch failure or a runtime error.', {
    target, tail: integer('Number of lines, defaults to 50.', 1),
  }, args => ['logs', select(args.target), ...option('--tail', args.tail)], { readOnlyHint: true }),
];

function tool(name, description, properties, argv, annotations = {}, required = []) {
  return {
    definition: {
      name, description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      annotations,
    },
    argv,
  };
}

function select(value) {
  return value && '--' + value;
}

function literal(value) {
  const token = String(value);
  if (/^-(?!\d|\.\d)/.test(token) || token.includes('\0')) {
    throw new Error('An argument value begins like a CLI option or contains a null character.');
  }
  return token;
}

function option(flag, value) {
  return value === undefined ? [] : [flag, literal(value)];
}

function diffArgs(args) {
  if (args.baseline !== undefined) return option('--diff', args.baseline);
  return args.diff ? ['--diff'] : [];
}

function inputState(args) {
  return args.state === 'hold' || args.state === 'release' ? '--' + args.state : undefined;
}

function inputResult(args) {
  return [args.diff !== false && '--diff', '--ticks', String(args.ticks ?? 1)];
}

function sameType(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return Number.isFinite(value);
  return !type || typeof value === type;
}

function getCall(name, args) {
  const entry = tools.find(tool => tool.definition.name === name);
  if (!entry) throw new Error('Unknown tool: ' + name);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object.');
  const { properties, required } = entry.definition.inputSchema;
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new Error('Missing required argument: ' + key);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw new Error('Unknown argument: ' + key);
    const spec = properties[key];
    if (!sameType(value, spec.type) ||
        (spec.enum && !spec.enum.includes(value)) || value < spec.minimum || value > spec.maximum) {
      throw new Error('Invalid value for ' + key + '. ' + spec.description);
    }
  }
  return {
    name,
    argv: entry.argv(args).filter(arg => typeof arg === 'string'),
    image: name === 'gdli_screenshot',
  };
}

function runCli(argv, cwd, signal) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, '--json', ...argv], {
      cwd, signal, windowsHide: true, encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      let result;
      try {
        result = JSON.parse(stdout);
      } catch {
        reject(new Error(error?.message && !stderr ? 'GDLI failed to return JSON: ' + (error.code || 'child_process') :
          stderr.trim() || 'GDLI failed to return JSON.'));
        return;
      }
      if (error && result.ok !== false) {
        reject(new Error('GDLI exited unsuccessfully after returning a result.'));
        return;
      }
      resolve(result);
    });
  });
}

function textResult(result) {
  return {
    content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
    ...(typeof result === 'string' ? {} : { structuredContent: result }),
  };
}

async function callTool(call, cwd, signal) {
  try {
    await fs.access(path.join(cwd, 'project.godot'));
  } catch {
    return { ...textResult('No project.godot was found in ' + cwd + '. Configure gdli-mcp with --project followed by the Godot project folder.'), isError: true };
  }

  const capture = call.image && await fs.mkdtemp(path.join(os.tmpdir(), 'gdli-mcp-'));
  try {
    const imagePath = capture && path.join(capture, 'screenshot.png');
    const argv = imagePath ? [...call.argv, '--out', imagePath] : call.argv;
    const result = await runCli(argv, cwd, signal);
    if (result.ok === false) return { ...textResult(result), isError: true };
    if (call.name === 'gdli_status') result.data.project = cwd;
    if (!imagePath) return textResult(result);

    const { width, height } = result.data;
    const image = await fs.readFile(imagePath);
    const reply = textResult({ width, height });
    reply.content.unshift({ type: 'image', mimeType: 'image/png', data: image.toString('base64') });
    return reply;
  } finally {
    if (capture) await fs.rm(capture, { recursive: true, force: true });
  }
}

module.exports = { definitions: tools.map(entry => entry.definition), getCall, callTool, textResult };
