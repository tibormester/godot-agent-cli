import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const pause = 'src/scenes/UI/GameUI/PauseMenu/PauseMenu';
const selector = 'src/scenes/UI/MainMenu/LevelSelector/LevelSelector';
const hints = 'src/scenes/Game/CutScenes/Tutorial1Scripts/TutorialCutsceneDisplayControls.gd';
const hintBounds = `\tvar canvas := get_viewport().get_canvas_transform()
\tvar area := get_viewport_rect().size
\tvar padding := Vector2(56, 56) * maxf(1.0, canvas.get_scale().x)
\tvar desired := canvas * carrier.global_position + Vector2(0, -72)
\tvar screen_point := desired.clamp(padding, area - padding)
\thint.global_position = canvas.affine_inverse() * screen_point`;
const pauseLayout = `func _layout_modal() -> void:
\t_modal.size = size * Vector2(0.85, 0.8)
\t_targetPosition = (size - _modal.size) / 2.0
\t_hiddenPosition = Vector2(_targetPosition.x, -_modal.size.y)
\tif not _isTransitioning:
\t\t_modal.position = _targetPosition`;

export const visualCases = {
  'pause-menu-resize': {
    category: 'visual',
    prompt: 'Load Tutorial 4 from the level selector and finish the intro or skip it with Escape during dialogue. Open Pause at 1280×720, resize to 800×600 while paused, then close and reopen Pause. The panel drifts off center and the Music and SFX controls crowd or clip. Keep the modal centered after resizing and reopening, keep both labeled sliders usable inside it, and preserve the pause toggle and transitions.',
    failures: ['pause modal is centered', 'pause sliders stay inside the modal'],
    reference: [
      [pause + '.gd', '\t_targetPosition = _modal.position\n\t_hiddenPosition.x = _modal.position.x',
        '\t_modal.set_anchors_preset(Control.PRESET_TOP_LEFT)\n\tresized.connect(_layout_modal)\n\t_layout_modal()\n\n\n' + pauseLayout],
      [pause + '.gd', '\t_isTransitioning = false\n\nfunc _playOutroAnimation', '\t_isTransitioning = false\n\t_layout_modal()\n\nfunc _playOutroAnimation'],
      [pause + '.tscn', 'theme_override_constants/separation = 60', 'theme_override_constants/separation = 20'],
      [pause + '.tscn', 'type="HBoxContainer" parent="Modal/VBoxContainer"', 'type="VBoxContainer" parent="Modal/VBoxContainer"'],
      [pause + '.tscn', 'theme_override_constants/separation = 100', 'theme_override_constants/separation = 14'],
    ],
    mutations: [
      [pause + '.gd', '\tresized.connect(_layout_modal)\n', ''],
      [pause + '.gd', '\t_layout_modal()\n\nfunc _playOutroAnimation', '\nfunc _playOutroAnimation'],
      [pause + '.tscn', 'type="VBoxContainer" parent="Modal/VBoxContainer"', 'type="HBoxContainer" parent="Modal/VBoxContainer"'],
      [pause + '.tscn', 'theme_override_constants/separation = 14', 'theme_override_constants/separation = 320'],
    ],
  },
  'tutorial-hint-placement': {
    category: 'visual',
    prompt: 'In Tutorial 1 the two keyboard overlays appear above the carriers after the intro. At 800×600, use F5 after the intro to reproduce a camera-edge situation. Both keyboard layouts can show the same keys and the hints can extend off-screen. Keep each full hint visible and closest to its own carrier at either edge and when the camera moves. Preserve how the hints fade and time out.',
    failures: ['each carrier has its own keyboard layout', 'hint sprites stay within the viewport'],
    reference: [
      [hints, '\t_controlsPosition[0].global_position = _leftPlayer.global_position\n\t_controlsPosition[1].global_position = _rightPlayer.global_position',
        '\t_place_hint(_controlsPosition[0], _leftPlayer)\n\t_place_hint(_controlsPosition[1], _rightPlayer)'],
      [hints, 'func _fadeOut() -> bool:', 'func _place_hint(hint: Node2D, carrier: Node2D) -> void:\n' + hintBounds + '\n\n\nfunc _fadeOut() -> bool:'],
    ],
    mutations: [
      [hints, 'controls.DisplayRight()', 'controls.DisplayLeft()'],
      [hints, hintBounds, '\thint.global_position = carrier.global_position + Vector2(0, -72)'],
    ],
  },
  'level-selector-compact': {
    category: 'visual',
    prompt: 'Open Level Selection from the main menu at 800×600. Narrow windows clip tutorial buttons, and selecting Mother Nature’s Wrath or The Last Stand opens the other tutorial. Keep all eight original labels visible, reachable, and correctly mapped. Keep the level selector usable at 1280×720 as well.',
    failures: ['selector buttons fit without overlap', 'selector buttons open their own tutorials'],
    reference: [
      [selector + '.gd', 'func changeOpenState() -> void:', `func _ready() -> void:
\tresized.connect(_update_columns)
\t_update_columns()


func _update_columns() -> void:
\t$MarginContainer/VBoxContainer/HBoxContainer.columns = 2 if size.x < 1000 else 4


func changeOpenState() -> void:`],
      [selector + '.tscn', 'type="HBoxContainer" parent="MarginContainer/VBoxContainer"', 'type="GridContainer" parent="MarginContainer/VBoxContainer"', true],
      [selector + '.tscn', 'alignment = 1\n\n[node name="Tutorial1"', 'theme_override_constants/h_separation = 12\n\n[node name="Tutorial1"'],
      [selector + '.tscn', '\n[node name="HBoxContainer2" type="GridContainer" parent="MarginContainer/VBoxContainer"]\nlayout_mode = 2\nsize_flags_vertical = 3\nalignment = 1\n', ''],
      [selector + '.tscn', '/HBoxContainer2', '/HBoxContainer', true],
    ],
    mutations: [
      [selector + '.gd', '2 if size.x < 1000 else 4', '4'],
      [selector + '.tscn', 'theme_override_constants/h_separation = 12', 'theme_override_constants/h_separation = 135'],
      [selector + '.gd', 'LevelManager.setTargetLevel(ResourceIds.LevelId.Tutorial7)\n\t_startGame()\n\nfunc _on_tutorial_8_pressed() -> void:\n\tLevelManager.setTargetLevel(ResourceIds.LevelId.Tutorial8)',
        'LevelManager.setTargetLevel(ResourceIds.LevelId.Tutorial8)\n\t_startGame()\n\nfunc _on_tutorial_8_pressed() -> void:\n\tLevelManager.setTargetLevel(ResourceIds.LevelId.Tutorial7)'],
    ],
  },
};

export function applyEdits(project, edits) {
  for (const [relative, before, after, multiple] of edits) {
    const file = path.join(project, relative);
    const content = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    const parts = content.split(before);
    if (parts.length < 2 || (!multiple && parts.length !== 2)) throw new Error(`Unexpected edit site in ${relative}: ${before}`);
    writeFileSync(file, parts.join(after));
  }
}

export function prepareVisual(project, support, id) {
  applyEdits(project, visualCases[id].reference);
  mkdirSync(path.join(project, 'benchmark_support'), { recursive: true });
  cpSync(support, path.join(project, 'benchmark_support', 'visual.gd'));
  applyEdits(project, [
    ['project.godot', '[autoload]\n', '[autoload]\nBenchmarkVisual="*res://benchmark_support/visual.gd"\n'],
    ['project.godot', 'window/size/mode=3', 'window/size/mode=0\nwindow/size/window_width_override=1280\nwindow/size/window_height_override=720'],
    ['project.godot', 'window/stretch/mode="canvas_items"', 'window/stretch/mode="disabled"'],
  ]);
  writeFileSync(path.join(project, 'benchmark_support', 'case.txt'), id + '\n');
}
