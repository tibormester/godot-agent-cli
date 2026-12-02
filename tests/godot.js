const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { DEFAULT_GODOT } = require('../addons/godot_agent_cli/cli/src/launch');

const godot = process.env.GODOT_BIN || (fs.existsSync(DEFAULT_GODOT) ? DEFAULT_GODOT : 'godot');
const skip = !process.env.GODOT_BIN && spawnSync(godot, ['--version']).status !== 0
  ? 'Set GODOT_BIN to run the engine integration tests' : false;

module.exports = { godot, skip };
