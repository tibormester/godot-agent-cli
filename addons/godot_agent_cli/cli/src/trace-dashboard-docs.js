const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {randomUUID} = require('node:crypto');
const {discover} = require('./discovery');
const {fetchRegistry} = require('./router');
const {currentSession} = require('./sessions');
const {killTracked, readOwner} = require('./processes');
const {DEFAULT_GODOT} = require('./launch');
const {catalogGroups, UNIVERSAL_FLAGS} = require('./trace-dashboard-catalog');
const {packagedGuides} = require('./trace-dashboard-guides');
const {projectPalette} = require('./trace-dashboard-colors');

const execute = promisify(execFile);
const modes = ['game', 'editor'];
const configPath = 'addons/godot_agent_cli/config.json';

function disabledModules(root) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, configPath), 'utf8'));
    return new Set(Array.isArray(config?.disabled) ? config.disabled.filter(module => module !== 'core') : []);
  } catch { return new Set(); }
}

function projectModules(root) {
  const dir = path.join(root, 'addons');
  let addons;
  try { addons = fs.readdirSync(dir, {withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return addons.filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name !== 'godot_agent_cli')
    .map(entry => path.join(dir, entry.name, 'gdli_module.gd'))
    .filter(file => fs.statSync(file, {throwIfNoEntry:false})?.isFile())
    .sort();
}

async function inspectProject(root) {
  const env = {...process.env, GDLI_DESCRIBE_VERBS:'1'};
  let result;
  try {
    result = await execute(DEFAULT_GODOT, ['--headless', '--path', root, '--script',
      'res://addons/godot_agent_cli/tools/describe_verbs.gd', '--', '--project'],
    {cwd:root, env, windowsHide:true, timeout:15000, maxBuffer:1024 * 1024});
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Godot was not found. Set GODOT_BIN before starting the dashboard.');
    if (error.killed) throw new Error('Godot timed out while generating the command reference.');
    throw new Error('Godot could not load the project’s GDLI command metadata.');
  }
  const marker = 'GDLI_PROJECT_VERBS:';
  const line = result.stdout.split(/\r?\n/).find(value => value.startsWith(marker));
  if (!line) throw new Error('Godot could not generate the project’s GDLI command metadata.');
  const commands = JSON.parse(line.slice(marker.length));
  if (!Array.isArray(commands)) throw new Error('Godot returned invalid GDLI command metadata.');
  const failed = result.stderr.split(/\r?\n/).find(value => /^(?:SCRIPT ERROR|ERROR):/.test(value));
  return {commands, warning:failed ? 'Godot reported a project registration error. Some commands may be missing.' : ''};
}

async function discoverRegistries(root, consoleSession) {
  let inherited = 'default';
  try { inherited = currentSession(); } catch { /* The console has its own session. */ }
  const sessions = [...new Set(['default', inherited, consoleSession])];
  const results = await Promise.allSettled(sessions.flatMap(session => modes.map(async mode => {
    const instance = await discover(root, mode, session);
    return instance && fetchRegistry(instance.port, {timeoutMs:1500, expect:instance});
  })));
  return results.filter(entry => entry.status === 'fulfilled' && Array.isArray(entry.value)).map(entry => entry.value);
}

function createDashboardDocs(root) {
  const session = 'dashboard-' + randomUUID();
  let liveRequest, generated, lastLive = [];

  function projectRegistry(refresh) {
    const modules = projectModules(root);
    if (!modules.length) {
      generated = undefined;
      return {commands:[]};
    }
    const stamp = JSON.stringify([...modules, path.join(root, 'project.godot')].map(file => {
      const stat = fs.statSync(file, {throwIfNoEntry:false});
      return [file, stat?.mtimeMs, stat?.size];
    }));
    if (refresh || generated?.stamp !== stamp) {
      const request = inspectProject(root).catch(error => ({commands:[], warning:error.message}));
      generated = {stamp, request};
    }
    return generated.request;
  }

  async function catalog({refresh = false} = {}) {
    liveRequest ??= discoverRegistries(root, session).finally(() => { liveRequest = undefined; });
    const [live, project] = await Promise.all([liveRequest, projectRegistry(refresh)]);
    lastLive = live;
    // Live commands can supplement registration that depends on an editor or game scene.
    const registries = [...live, project.commands];
    const groups = catalogGroups(registries, disabledModules(root));
    return {groups, customAvailable:groups.some(group => group.category === 'project'),
      discoveryWarning:project.warning, universalFlags:UNIVERSAL_FLAGS};
  }

  async function burstCommands() {
    const project = await projectRegistry(false);
    const registry = [...lastLive.flat(), ...project.commands];
    return {registry, palette:projectPalette(registry)};
  }

  async function close() {
    await Promise.all(modes.map(async mode => {
      const owner = readOwner(root, mode, session);
      if (owner) await killTracked(root, mode, owner.pid, session, owner.launch_id);
    }));
  }

  return {session, catalog, burstCommands, close, ...packagedGuides()};
}

module.exports = {createDashboardDocs};
