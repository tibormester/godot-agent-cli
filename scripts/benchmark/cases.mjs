import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyEdits, visualCases } from './elemental/visual.mjs';

const arenaSource = 'addons/gdli_plugin_example/demo';
export const cli = 'addons/godot_agent_cli/cli/bin/gdli.js';

const arenaCases = {
  'inventory-rejection': {
    prompt: 'When the player drags a coin from an inventory slot onto a slot containing a gem, the drop is rejected but the coin falls out of the inventory. Fix the transfer so both slots keep their original items on rejection. Keep moving to an empty slot and deliberately dropping an item onto the arena floor working. Reproduce by picking up the coin and gem into different slots first.',
    file: 'inventory_controller.gd',
    failure: 'rejected drop restores the source coin',
    original: 'if add_loot_to_slot(dragging_loot, drag_source_slot):',
    mutation: 'if add_loot_to_slot(dragging_loot, target_slot):',
  },
  'wave-loot': {
    prompt: 'Starting the next wave removes uncollected loot from the arena floor. Fix the transition so the player can collect existing drops after the next wave starts. The wave number, enemy spawn, and next-wave dialog should still update normally. The game starts with wave one complete and two items on the floor for reproduction.',
    file: 'arena_controller.gd',
    failure: 'next wave preserves the existing loot',
    original: 'func start_next_wave() -> void:\n\twave += 1\n\tspawn_wave()',
    mutation: 'func start_next_wave() -> void:\n\twave += 1\n\t_clear_children_now(loot_root)\n\tspawn_wave()',
  },
};

const elementalCases = {
  'character-diagonal': {
    prompt: 'In Elemental Delivery, a carrier moves faster when two direction keys are held together than with one key. Fix diagonal movement for both carriers. Keep single-axis movement and cancellation of opposing keys working.',
    file: 'src/scenes/Game/PlayerCharacter/Character.gd',
    failure: 'diagonal speed matches single-axis speed',
    original: 'return input_vector.normalized()',
    mutation: 'return input_vector',
  },
  'audio-crossfade': {
    prompt: 'During Elemental Delivery music transitions, the incoming track fades back to silence while the previous track stays loud. Restore the crossfade so the new track comes up and the previous track fades out. Keep the track switch and playback-position continuity.',
    file: 'src/autoload/AudioManager/MusicManager.gd',
    failure: 'outgoing track fades to silence',
    original: 'fadeOut(duration*2, false)',
    mutation: 'fadeOut(duration*2, true)',
  },
  'tutorial-controls': {
    prompt: 'After the introductory dialogue in Tutorial 1, both carriers display the same keyboard hints. Restore the separate control hints above the left and right carrier. Keep their existing appearance and timeout behavior.',
    file: 'src/scenes/Game/CutScenes/Tutorial1Scripts/TutorialCutsceneDisplayControls.gd',
    failure: 'right carrier shows only its own controls',
    original: 'controls.DisplayRight()',
    mutation: 'controls.DisplayLeft()',
  },
};

export const suites = {
  arena: {
    cases: arenaCases, scene: 'res://arena/main.tscn', repair: ['arena'], grader: 'grade.gd', frames: 120,
  },
  elemental: {
    cases: { ...elementalCases, ...visualCases }, scene: 'res://src/scenes/Main.tscn', repair: ['src', 'resources', 'assets'],
    grader: 'elemental/grade.gd', frames: 240,
  },
};

function replace(file, original, replacement) {
  const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const parts = source.split(original);
  if (parts.length !== 2) throw new Error(`Expected exactly one injection site in ${file}`);
  writeFileSync(file, parts.join(replacement));
}

const gdliAutoload = 'GodotAgentCli="*res://addons/godot_agent_cli/core/server.gd"';
const gdliEditorPlugin = '"res://addons/godot_agent_cli/plugin.cfg"';

export function prepareArena(repo, project, id) {
  mkdirSync(path.join(project, 'arena'), { recursive: true });
  const source = path.join(repo, arenaSource);
  const files = ['main.gd', 'main.gd.uid', 'main.tscn', 'arena_controller.gd', 'inventory_controller.gd', 'demo_config.gd', 'demo_visual_factory.gd'];
  for (const file of files) {
    let content = readFileSync(path.join(source, file), 'utf8').replaceAll('\r\n', '\n')
      .replaceAll(`res://${arenaSource}/`, 'res://arena/').replaceAll('gdli_demo_', 'arena_');
    if (file === 'main.tscn') content = content.split('[node name="TutorialPopup"')[0].trimEnd() + '\n';
    if (file === 'demo_config.gd') {
      content = content.replace(/const TERMINAL_HINT[\s\S]*?(?=const ACTION_MOVE_UP)/, '')
        .replace(/const TUTORIAL_TYPE_DELAY[\s\S]*?(?=static func ensure_demo_input_actions)/, '');
    }
    if (file === 'main.gd') {
      content = content.replace(/^signal terminal_command_finished.*\n/m, '')
        .replace(/^const (?:Recording|Terminal|Tutorial)Controller.*\n/gm, '')
        .replace(/^@onready var (?:terminal_panel|terminal_shade|terminal_output|tutorial_button|input_row|command_input|submit_button|tutorial_popup|tutorial_title|tutorial_body).*\n/gm, '')
        .replace(/^var (?:recording|terminal|tutorial)_controller\n/gm, '')
        .replace(/^func (?:setup_demo_project_globals|gdli_plugin_example_\w+|clear_console|_start_tutorial_autoplay|_terminal_submit_blocked)\([^\n]*\n(?:\t[^\n]*\n|\n)*/gm, '')
        .replace(/^\t(?:terminal|recording|tutorial)_controller.*\n/gm, line => line.includes('.bind(') ? line : '')
        .replace(/\tterminal_controller\.bind\([\s\S]*?\}, terminal_controller, recording_controller, reset_demo_state\)\n/, '')
        .replace(/\tif tutorial_controller\.active[\s\S]*?(?=\tif event is InputEventMouseButton)/, '')
        .replace('terminal_controller.has_input_focus()', 'false')
        .replace('\tinventory_controller.update_inventory_ui()\n\t_update_status()',
          '\tinventory_controller.update_inventory_ui()\n\ttutorial_spawn_loot()\n' +
          (id === 'wave-loot' ? '\tarena_controller.finish_wave()\n' : '') + '\t_update_status()');
    }
    writeFileSync(path.join(project, 'arena', file), content);
  }
  const projectFile = path.join(project, 'project.godot');
  cpSync(path.join(repo, 'project.godot'), projectFile);
  replace(projectFile, `res://${arenaSource}/main.tscn`, suites.arena.scene);
  replace(projectFile, 'config/name="gdli"', 'config/name="Arena"');
  replace(projectFile, 'project/assembly_name="gdli"', 'project/assembly_name="Arena"');
  replace(projectFile, gdliAutoload + '\n', '');
  replace(projectFile, `enabled=PackedStringArray(${gdliEditorPlugin})`, 'enabled=PackedStringArray()');
  writeFileSync(path.join(project, '.gitignore'), '.godot/\n');
}

export function installGdli(repo, project, elementalAddon) {
  const addon = 'addons/godot_agent_cli';
  cpSync(path.join(repo, addon), path.join(project, addon), {
    recursive: true,
    filter: file => !['dist', 'node_modules'].includes(path.basename(file)),
  });
  const filename = path.join(project, 'project.godot');
  const source = readFileSync(filename, 'utf8').replaceAll('\r\n', '\n');
  writeFileSync(filename, source.replace('[autoload]\n', `[autoload]\n${gdliAutoload}\n`)
    .replace(/^(enabled=PackedStringArray\()([^\n]*)\)$/m,
      (_, prefix, existing) => `${prefix}${existing ? `${existing}, ` : ''}${gdliEditorPlugin})`));
  if (elementalAddon) {
    cpSync(elementalAddon, path.join(project, 'addons', 'elemental'), { recursive: true });
  }
}

export function assertToolFree(project) {
  const matches = /gdli|godot_agent_cli|GodotAgentCli/i;
  for (const file of readdirSync(project, { recursive: true })) {
    const segments = file.split(path.sep);
    if (segments.some(segment => segment === '.godot' || segment === '.git')) continue;
    if (matches.test(file)) throw new Error(`Unexpected tool context in fixture: ${file}`);
    if (/\.(?:gd|tscn|tres|godot|cfg|md)$/i.test(file) && matches.test(readFileSync(path.join(project, file), 'utf8'))) {
      throw new Error(`Unexpected tool context in fixture: ${file}`);
    }
  }
}

export function inject(project, suite, id) {
  const { file, original, mutation, mutations } = suite.cases[id];
  if (mutations) {
    applyEdits(project, mutations);
    return;
  }
  replace(path.join(project, suite === suites.arena ? path.join('arena', file) : file), original, mutation);
}
