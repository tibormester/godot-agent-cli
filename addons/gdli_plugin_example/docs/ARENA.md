# Playtest the example arena

Use GDLI to swing a sword, drag a coin into inventory, and see what changed in the scene. The example is a small 2D game with a terminal that also accepts GDLI commands.

## Open the arena

Open the repository project in Godot, or use a project with both `addons/godot_agent_cli` and `addons/gdli_plugin_example` from the release ZIP. For a separate project, enable **Godot Agent CLI** under **Project → Project Settings → Plugins** and set the viewport to 1280 × 720 to match the demo.

Open `res://addons/gdli_plugin_example/demo/main.tscn` and choose **Run Current Scene** (F6). In a terminal at the project root, run the commands below. You can also use `node addons/godot_agent_cli/cli/bin/gdli.js` in place of `gdli`.

```sh
gdli status
gdli gdli_plugin example greet Explorer
```

Look for `game: up` and `hello, Explorer`. The greeting comes from the example addon. In the game, the **?** button starts a guided tour. Press Enter to run each suggested command. [View the arena and terminal](assets/demo-console.webp)

## Land two hits

Use WASD to move the blue player close to the red enemy on the right. Click toward it to swing, or send the two clicks from the terminal using its scene path.

```sh
gdli click --ref Arena/Enemies/Enemy1 --diff --ticks 2
gdli click --ref Arena/Enemies/Enemy1 --diff --ticks 2
```

On the first hit, the enemy’s health bar shrinks from 38 to 19 pixels wide. On the second, the diff shows `Arena/Enemies/Enemy1` removed and `Arena/Loot/Loot1` added. Drag the drop onto an inventory slot to pick it up. [View a sword swing](assets/demo-after-click.webp)

## Verify a pickup

Reload the arena for an empty inventory. The included setup script places a coin and a gem in the same spots on every run. Give the terminal overlay four seconds to collapse as GDLI saves the checkpoint. The coin is then clear to drag onto the first slot.

```sh
gdli scene load res://addons/gdli_plugin_example/demo/main.tscn --game
gdli eval --file res://addons/gdli_plugin_example/demo/tutorial_steps/02_spawn_loot.gd
gdli inspect --root Arena/Loot --depth 1 --mark before_pickup --time 4
gdli drag --ref Arena/Loot/Loot1 --ref2 Hud/InventoryPanel/Margin/Rows/Slots/Slot1 --diff --ticks 2
gdli inspect --diff before_pickup
```

The diff lists `Arena/Loot/Loot1` under `removed`. Slot 1 changes from `Empty` to `Coin` with a count of `1/5`. Use the example addon's collection command for the remaining gem, then capture the result.

```sh
gdli gdli_plugin example items collect best --diff --ticks 2 --data
gdli screenshot --out arena-inventory.webp
```

The command reports a gem in slot 2. The screenshot shows one coin, one gem, and no loot left on the ground. [View the filled inventory slots](assets/demo-diff-workflow.webp)

## Record the guided tour

With the game running and FFmpeg on your path, run the following command for a short clip. The tour resets the arena and submits its own commands.

```sh
gdli gdli_plugin example setup --autoplay --record --record-seconds 5 --record-out res://arena-tour.webm
```

The game writes `arena-tour.webm` to the project root at 640 pixels wide and 8 frames per second. Wait for the terminal’s “recording saved” message before stopping the game. For other capture settings, run `gdli help gdli_plugin example setup`. [Watch a longer sample recording](assets/demo-autoplay.webm)
