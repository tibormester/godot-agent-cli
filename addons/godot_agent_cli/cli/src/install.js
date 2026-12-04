const fs = require('fs');
const path = require('path');

// The CLI ships nested inside the addon (this module is addons/godot_agent_cli/cli/src/install.js),
// so the addon to copy is two levels up. One source of truth, identical for the npm and Asset
// Library install paths.
const SRC_ADDON = path.resolve(__dirname, '..', '..');
const PACKED_EVOLUTION = path.join(SRC_ADDON, 'dist', 'gdli_evolution');
const SOURCE_EVOLUTION = path.resolve(SRC_ADDON, '..', 'gdli_evolution');
const skipped = new Set(['dist', 'node_modules', '.gdli', '.git', '.godot']);

function copyEvolution(source, dest) {
  fs.cpSync(source, dest, {recursive:true, filter:file => {
    const name = path.basename(file);
    return !skipped.has(name) && (!name.startsWith('.') || name === '.gdignore');
  }});
}

function sameDirectory(source, dest) {
  return fs.existsSync(dest) && fs.realpathSync(source) === fs.realpathSync(dest);
}

function install(opts, rest) {
  const dir = (rest && rest[0]) || opts.cwd || process.cwd();
  if (!fs.existsSync(SRC_ADDON)) {
    return { line: `bundled addon not found at ${SRC_ADDON}`, ok: false };
  }
  // Source checkouts and AssetLib installations already have sibling add-ons. npm
  // carries the matching Evolution sources inside the one published package.
  const inAddons = path.basename(path.dirname(SRC_ADDON)) === 'addons' && path.basename(SRC_ADDON) === 'godot_agent_cli';
  const source = inAddons && fs.existsSync(path.join(SOURCE_EVOLUTION, 'plugin.cfg')) ? SOURCE_EVOLUTION : PACKED_EVOLUTION;
  if (!fs.existsSync(path.join(source, 'plugin.cfg'))) return { ok:false, line:'The GDLI distribution is missing its Evolution add-on. Reinstall the complete GDLI package.' };
  const dest = path.resolve(dir, 'addons', 'godot_agent_cli');
  const evolution = path.resolve(dir, 'addons', 'gdli_evolution');
  const existed = fs.existsSync(dest);
  const bundledConfig = path.join(SRC_ADDON, 'config.json');
  const dist = path.join(SRC_ADDON, 'dist');
  const same = sameDirectory(SRC_ADDON, dest);
  if (!same) {
    fs.cpSync(SRC_ADDON, dest, { recursive: true, filter: file => file !== bundledConfig && file !== dist && !skipped.has(path.basename(file)) });
    // The bundled config supplies defaults. Once installed, the project owns its settings.
    try {
      fs.copyFileSync(bundledConfig, path.join(dest, 'config.json'), fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (!sameDirectory(source, evolution)) copyEvolution(source, evolution);
  const lines = [
    `Installed Godot Agent CLI in ${dest} and GDLI Evolution in ${evolution}.`,
    'Enable Godot Agent CLI in Project Settings → Plugins. Enable GDLI Evolution there when you want autonomous project updates.',
  ];
  return { line: lines.join('\n'), ok: true, dest, evolution, overwrote: existed && !same };
}

module.exports = { install, SRC_ADDON, PACKED_EVOLUTION, SOURCE_EVOLUTION, copyEvolution };
