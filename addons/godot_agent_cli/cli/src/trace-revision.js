const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

// Godot writes editor_plugins/enabled as a PackedStringArray of resource paths.
// Restrict the lookup to that property so comments and plugin settings elsewhere
// in project.godot cannot turn on revision capture.
function evolutionEnabled(root) {
  if (!fs.existsSync(path.join(root, 'addons/gdli_evolution/gdli_module.gd'))) return false;
  let config;
  try { config = fs.readFileSync(path.join(root, 'project.godot'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const sections = config.split(/^[ \t]*\[([^\]\r\n]+)\][ \t]*(?:;[^\r\n]*)?\r?$/m);
  const index = sections.findIndex((name, i) => i % 2 === 1 && name === 'editor_plugins');
  if (index < 0) return false;
  const list = /^[ \t]*enabled[ \t]*=[ \t]*PackedStringArray\s*\(((?:\s|,|"(?:\\.|[^"\\])*"|;[^\r\n]*)*)\)/m.exec(sections[index + 1]);
  return Boolean(list && [...list[1].matchAll(/;[^\r\n]*|"(?:\\.|[^"\\])*"/g)]
    .some(([token]) => token === '"res://addons/gdli_evolution/plugin.cfg"'));
}

// A project may be nested in a larger repository. Only the observed project's
// files affect its snapshot. GDLI and Godot runtime state are generated locally.
function projectRevision(root, enabled = evolutionEnabled(root)) {
  if (!enabled) return;
  const result = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain=v2', '--branch',
    '--untracked-files=normal', '--', '.', ':(exclude).gdli', ':(exclude).godot'],
  {cwd:root, encoding:'utf8', windowsHide:true, timeout:2000, maxBuffer:256 * 1024});
  if (result.status !== 0) return;
  const lines = result.stdout.trimEnd().split(/\r?\n/);
  if (lines.some(line => !line.startsWith('# '))) return;
  return lines.find(line => /^# branch\.oid (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(line))?.split(' ')[2];
}

// The optional evolution module uses the same clean-tree test at Godot startup.
if (require.main === module) process.stdout.write(projectRevision(process.argv[2]) || '');
module.exports = {projectRevision, evolutionEnabled};
