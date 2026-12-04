---
name: gdli-playtest-review
description: Use when playtesting a Godot feature with GDLI. Exercise player input, find UI controls by node ref, and compare screenshots with scene-tree changes.
---

# Playtest a feature with GDLI

Identify the player action and its expected visible result. Run the game with the feature available, then use input to reach the state under review. Keep any scripted setup separate in your report so the reader can reproduce the player interaction.

When tracing a playtest, label the launch or first command with the player outcome you are checking, e.g. `gdli launch --intent "Check that closing inventory restores movement"`. Subsequent commands inherit it in the same chat and playtest.

## Capture an interaction

1. Capture the starting view with `gdli screenshot --game --out before.webp`. Run `gdli inspect --game --ui` to find the visible Control you want. Each entry has a scene-relative path, a `type`, a `ref`, a `rect` in the form `[x, y, width, height]`, and captured properties such as `props.text` when available.
2. Record the starting scene state with `gdli inspect --game --mark before`.
3. Act on the control. For example, if inspection returned `@e4` for your button, run `gdli click --ref '@e4' --diff --ticks 1`. The result lists added nodes, removed nodes, and changed properties. Choose the ref reported by your game.
4. Capture the resulting view with `gdli screenshot --game --out after.webp`. Run `gdli inspect --game --diff before` to compare the whole interaction with the starting state. Inspect again if a new menu opens or a control moves.

For example, after clicking an inventory slot, compare its displayed quantity with the change to the slot's label in the diff. If the feature uses custom drawing, identify which part of the result you could verify visually and which state the scene tree exposed.

## Target controls and gameplay

- `click`, `hover`, `scroll`, and `release` accept a scene-relative path or an inspected ref with `--ref`. A Control resolves to its center. Use coordinates when a test depends on a specific position within a control.
- `drag` accepts `--ref` for its start and `--ref2` for its destination. Add `--hold` to keep the button down and use `release` to drop it. `enter text` accepts `--ref` for a text field.
- Use `gdli key I` for an I-key press or `gdli act <action>` with an action defined in the project's Input Map. Use `--hold` and `--release` for sustained input.
- A ref stays with its live node in that process across inspections, renames, and reparenting. After a node is freed or the game restarts, run `inspect` to find the current target. For a smaller snapshot use `gdli inspect --game --root <path>`.
- To omit an unrelated subtree from one comparison, pass a scene-relative pattern such as `--ignore "DebugOverlay"`. For a whole run, use `gdli ignore add DebugOverlay --game` and remove that pattern afterward.

## Limit a review to player input

If the test calls for restricting available commands, first record the settings shown by `gdli config`. Use `gdli config --disable <module>` once per module you want to turn off, such as `eval`, `node`, `scene`, `file`, or a project plugin that changes gameplay state. Module settings persist in the project. Restore the reviewed settings with `gdli config --enable <module>` for each module you disabled.

## Report the result

List the input sequence, the expected behavior, and what you observed. Include the before and after images and the relevant diff entries. The optional arena example shows this workflow for moving loot into an inventory slot. [Arena walkthrough](https://github.com/tibormester/godot-agent-cli/blob/main/addons/gdli_plugin_example/docs/ARENA.md)
