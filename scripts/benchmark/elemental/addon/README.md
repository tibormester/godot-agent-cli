# Elemental

Copy this directory to `addons/elemental` in an Elemental Delivery project with GDLI installed. Restart the game so GDLI discovers the module.

```sh
gdli elemental open 4
gdli elemental play 30:right/right 12:up-right/down+drop 20:idle/idle
gdli elemental state
```

`open` starts or reuses a regular GDLI game and resets the chosen tutorial (1–8). It skips the opening cutscene and returns when the carriers are ready. Use `--intro` to test the opening cutscene. To keep a headless game running across commands, start it with `gdli launch --headless` before `open`.

`play` takes phases in `ticks:left/right` order. Give either carrier a cardinal direction, a diagonal such as `up-right`, or `idle`. Append `+drop` to hold the platform door input during that phase. Phases run consecutively in one call, up to 600 physics ticks total. The command releases the actions it pressed and returns `state` with `ticks` completed. Run without holding gameplay keys yourself when reproducing a sequence.

`state` reports the current phase, paused and cutscene flags, both carrier positions, the platform position and angle, door angle, cargo count, and each altar's count, limit, and requested element. Add `--cargo` to see individual crate positions.

```sh
gdli elemental open 4 --step
gdli elemental setup cargo fire
gdli elemental play 1:up-right/down+drop
gdli elemental play 11:up-right/down+drop 20:idle/idle
```

`--step` holds the scene tree paused between commands, so callers can inspect the scene without advancing normal gameplay physics. Open the level again to replay from its starting state. Open without `--step` to return to live play. `--step` and `--intro` are mutually exclusive. Godot timers that process while paused, wall-clock effects, and random spawns can still affect a replay.

### Test fixtures

```sh
gdli elemental setup cargo water 120 -40
gdli elemental setup altar left
gdli elemental setup music fire
```

- `setup cargo` places a fire or water crate above the platform by default. Supply both coordinates to place it at a world position.
- `setup altar` puts a matching crate inside the left or right altar's trigger and waits for the game to register collection. Use it during live play.
- `setup music` starts the `fire`, `wind`, `water`, or `menu` track.
