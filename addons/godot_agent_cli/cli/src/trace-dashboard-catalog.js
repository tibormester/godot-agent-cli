const { META_VERBS, renderVerbHelp, STATIC_USAGE, UNIVERSAL_FLAGS } = require('./format');
const builtin = require('../docs/builtin-verbs.json');

const moduleTitles = {
  cli: 'CLI and sessions', core: 'Runtime and configuration', observe: 'Inspect and observe',
  scene: 'Scenes', node: 'Nodes', input: 'Player input', introspect: 'Godot classes',
  eval: 'GDScript', file: 'Project files', traces: 'Tracing and reviews',
};
const builtinByName = new Map(builtin.map(command => [command.name, command]));
const cliDetails = {
  launch: ['Start a Godot game or editor in this session.', '[--game|--editor] [--scene PATH] [--headless|--foreground] [--in-editor] [--godot PATH]', '--headless'],
  status: ['Show the Godot processes in this session.', '[PROJECT]', ''],
  kill: ['Stop GDLI-owned Godot processes in this session.', '[--game|--editor|--both|--in-editor]', ''],
  check: ['Compile-check the project’s GDScript files.', '', ''],
  install: ['Copy the bundled add-on to a Godot project.', '[PROJECT]'],
  help: ['Show available commands or the help for a specific command.', '[COMMAND]', ''],
  verbs: ['List the enabled runtime commands and project extensions.', '', ''],
};
const traceDetails = {
  help: ['Show tracing help.'],
  status: ['Check recording status and acknowledge any recording issues with --clear-errors.'],
  enable: ['Enable trace recording in this project.'],
  disable: ['Disable trace recording in this project.'],
  parameters: ['Set whether recording keeps parameter values.', 'on|off', '<on-or-off>'],
  report: ['Read a compact summary of recorded calls.'],
  show: ['Open one or more bursts by alias or ID.', 'BURST[,BURST]', '<burst>'],
  view: ['Write a standalone HTML trace report.'],
  dashboard: ['Start the local GDLI dashboard.'],
  due: ['Check whether there is enough new evidence for a review.'],
  next: ['Get the next review task and its instructions.'],
  prepare: ['Freeze new evidence or resume its prepared packet.'],
  packets: ['List recent evidence packets.'],
  finish: ['Mark an evidence packet as reviewed.', 'PACKET', '<packet>'],
  record: ['Record a finding or revision from a structured JSON file.', '', '--file <finding-file>'],
  findings: ['List recent findings or show the history of one finding.', '[FINDING]'],
  correct: ['Append a human correction to a finding.', 'FINDING', '<finding> --note <correction>'],
  health: ['Check candidate changes against a Git baseline.'],
};
const builtinExamples = {
  'class info': 'Node', 'node get': '.', 'eval': '"root.get_child_count()"',
};

function commandCategory(name, origin) {
  if (!name || name === 'unknown') return 'unknown';
  if (origin === 'project') return 'project';
  if (name === 'traces' || name.startsWith('traces ')) return 'traces';
  if (META_VERBS.has(name)) return 'cli';
  return builtinByName.get(name)?.module || (origin === 'builtin' ? 'unknown' : 'project');
}

function commandText(name, tail) {
  return 'gdli ' + name + (tail ? ' ' + tail : '');
}

function clientCommand(name, details, extra = '') {
  const [description = '', usage = '', example = ''] = details || [];
  return {
    name, description, target: 'local', needsArguments: /<[^>]+>/.test(example),
    example: commandText(name, example),
    help: [description, commandText(name, [usage, extra].filter(Boolean).join(' '))].filter(Boolean).join('\n\n'),
  };
}

function runtimeCommand(verb) {
  const required = verb.args.filter(arg => arg.required);
  const template = required.flatMap(({name, type}) => {
    if (!name.startsWith('-')) return ['<' + name + '>'];
    return type === 'bool' ? [name] : [name, '<' + name.replace(/^-+/, '') + '>'];
  }).join(' ');
  const example = Object.hasOwn(builtinExamples, verb.name) && verb.origin !== 'project' ? builtinExamples[verb.name] : template;
  return {
    name: verb.name, description: verb.help, target: verb.target,
    help: renderVerbHelp(verb), needsArguments: /<[^>]+>/.test(example), example: commandText(verb.name, example),
  };
}

function validVerb(verb) {
  return typeof verb?.module === 'string' && verb.module.length > 0 &&
    typeof verb.name === 'string' && /^[\w-]+(?: [\w-]+)*$/.test(verb.name) &&
    typeof verb.help === 'string' && typeof verb.target === 'string' && Array.isArray(verb.args) &&
    verb.args.every(arg => typeof arg?.name === 'string' && typeof arg.type === 'string');
}

function catalogGroups(registries, disabled) {
  // A live registry can add or override commands. Begin with bundled help so engine docs
  // remain available before launch and after a project command disables a module.
  const runtime = new Map(builtin.map(verb => [verb.name, verb]));
  for (const registry of registries) {
    for (const verb of registry) if (validVerb(verb)) runtime.set(verb.name, verb);
  }
  const groups = new Map();
  function group(id, title, category, help) {
    if (!groups.has(id)) groups.set(id, {id, title, category, help, commands: []});
    return groups.get(id).commands;
  }
  const cli = group('cli', moduleTitles.cli, 'cli', STATIC_USAGE);
  for (const name of [...META_VERBS].sort()) cli.push(clientCommand(name, cliDetails[name]));
  for (const verb of [...runtime.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (META_VERBS.has(verb.name)) continue; // The CLI intercepts these names.
    const isBuiltin = verb.origin === 'builtin' || (!verb.origin && builtinByName.get(verb.name)?.module === verb.module);
    const id = isBuiltin ? verb.module : 'project:' + verb.module;
    const commands = group(id, isBuiltin ? (moduleTitles[id] || verb.module) : verb.module, isBuiltin ? id : 'project');
    commands.push({...runtimeCommand(verb), disabled:disabled.has(verb.module)});
  }
  // Read command names and switches from the same parser used by the CLI.
  const { flags, HELP, booleanFlags } = require('./traces');
  const traces = group('traces', moduleTitles.traces, 'traces', HELP);
  for (const [name, options] of Object.entries(flags)) {
    const optionHelp = options.map(option => '[--' + option + (booleanFlags.has(option) ? '' : ' <' + option + '>') + ']').join(' ');
    traces.push(clientCommand('traces ' + name, traceDetails[name], optionHelp));
  }
  return [...groups.values()];
}

function burstCommandGroups(burst, registry, selectedPaths) {
  const root = name => name.split(' ', 1)[0];
  const names = new Set([...META_VERBS, ...builtinByName.keys()]);
  const coreRoots = new Set(Array.from(names, root));
  const namespaces = new Map();
  for (const verb of registry) {
    if (verb.origin !== 'project' || !validVerb(verb)) continue;
    names.add(verb.name);
    const namespace = root(verb.name);
    const owner = namespaces.get(namespace);
    // A shared command prefix stays in one tree so its parent controls every child.
    namespaces.set(namespace, owner && owner !== verb.module ? namespace : verb.module);
  }
  for (const name of Object.keys(burst.verbs)) {
    names.add(name);
    if (commandCategory(name, burst.verbOrigins.get(name)) !== 'project') coreRoots.add(root(name));
  }
  for (const name of selectedPaths) names.add(name);

  const groups = new Map([['', []]]);
  for (const name of [...names].sort()) {
    if (!/^[\w-]+(?: [\w-]+)*$/.test(name) || name.length > 200) continue;
    const namespace = root(name);
    const group = coreRoots.has(namespace) ? '' : namespaces.get(namespace) || namespace;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(name);
  }
  return groups;
}

module.exports = { catalogGroups, commandCategory, burstCommandGroups, UNIVERSAL_FLAGS };
