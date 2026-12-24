# Role perks: levels, better drops, extra hearts

Each standing role ([survivalist](SURVIVALIST.md), [farmer and miner](FARMER_MINER.md)) has a level from 1 to 10. It grows by working **for** players or **next to** them, and gives the bot better drops while that role is on. Branch `role-perks`.

## Assessment: can server mods do this?

Yes, and without mods. A **datapack** is enough: loot tables can read a player's scoreboard score, and to the server the bots are ordinary players.

| Option | Verdict |
|---|---|
| Fabric / Forge mods | No. The server would have to leave Paper, and mods that add content need a modded client, which mineflayer isn't |
| **Datapack** | Chosen. JSON in the world folder. No Java, nothing to install for players |
| Own Paper plugin | Works too, and can do things a datapack can't (custom menus, reacting to any event), at the price of a Java 21 build. The next step if perks outgrow drops and attributes |
| AuraSkills | Supports 1.21.9 (2.3.8 and later), but levels every player by their own activity; roles and teamwork would be bent on top of it |

What a datapack can still add without a plugin: any attribute (walking or mining speed, reach, armor), potion effects, other drops. What it can't: anything with a screen of its own.

## What a level gives

| Role | Level 1 to 10 | From |
|---|---|---|
| miner | 5% to 50% chance of a second drop | every ore that drops an item, stone, deepslate and nether |
| farmer | same | ripe wheat, carrots, potatoes, beetroot; melon slices |
| survivalist | same | cows, mooshrooms, pigs, sheep (meat), chickens, rabbits; zombies, husks, drowned, skeletons, strays, spiders, creepers |
| survivalist | +0.5% to +5% chance of an apple | oak and dark oak leaves |
| survivalist | half a heart per 2 levels gained: 10 hearts at levels 1-2, 10.5 at 3-4, 11 at 5-6, 11.5 at 7-8, 12 at 9-10 | |

- The second drop is a normal one with a bare tool: Fortune and Looting don't multiply it.
- Only for what the bot itself breaks or kills, only while the role is on. Everybody else's drops are vanilla.
- **No duplicating:** nothing with silk touch, nothing from unripe crops, and no block that drops itself (logs, stone, pumpkins, ancient debris).
- Rare mob drops (iron from zombies, spider eyes, rabbit feet) stay vanilla.
- Dying takes the extra hearts away for about 2 seconds; the bot asks for them again after respawning. The guard's thresholds (retreat at 8 health, rest below 12) are the same at every level.

## How it levels up

XP goes to the role that is on; each role keeps its own.

| | XP |
|---|---|
| a request a player made, finished | 2 per minute it took, at least 2, at most 20 |
| the role's own work with a player within 64 blocks | 1 per minute |
| work with nobody near, failed work, following, walking about, sleeping | 0 |

Level L to L+1 takes 30 x L XP: level 2 after half an hour together, level 5 after 5 hours, level 10 after 22 (half that on requests alone). Work that was called off still counts, since a mining trip normally ends that way.

"What level are you?" works (it is in the context line), and it says so once when it reaches a level.

## Switching it on

```
npm run perks:install          # writes data/world/datapacks/role-perks
docker compose restart minecraft
```

Start the server once before the first install: the tables are made from its own jar. **Run it again after a Minecraft update**, a change to the bots in `config/bots.yml`, or to `src/perks/numbers.ts`. `npm run perks:install -- --remove` takes it out. Without the datapack the bot still levels, without the bonuses, and logs that once.

## How it works

```
bot process                                         server (datapack role-perks)
role-levels.json ─► level ─► /trigger role_perk ─►  tick: score role_perk set?
                             set <role x 100 + level>  └► sync: perk_miner / perk_farmer / perk_survivalist = level,
                                                              max health modifier role_perks:health
                                                      loot table: vanilla pools + 1 pool, chance = score x 0.05
```

- `/trigger` is the one command a player without op may use on a score, and only after being enabled for it. The pack enables the bots by name and nobody else, and caps the level at 10. No RCON port or password. The model can't use it: `say` refuses slash commands.
- Sent after joining, after a respawn, on a role change and on a level-up.

| File | |
|---|---|
| `src/perks/numbers.ts` | every number above |
| `src/perks/tables.ts` | which tables, and the added pool (pure) |
| `src/perks/functions.ts` | the pack's functions (pure) |
| `src/perks/jar.ts`, `install.ts` | reads vanilla tables from the server jar, writes the pack |
| `src/role/progress.ts` | XP and level rules, `role-levels.json` in the bot's memory dir |
| `src/role/perk-sync.ts` | tells the server |

Telemetry: `role_xp`; a level-up is a `role_event`.

## Measured

`npm run perks:check` on the test server (Paper 1.21.9, 2026-12-24): a stand-in bot sets its level with `/trigger`, then the server breaks or kills each thing 2000 times as that bot. Under a minute, no model. All 78 checks pass:

| Average per block or mob | no role | level 1 | level 10 |
|---|---|---|---|
| iron ore | 1.00 | 1.05 | 1.49 |
| diamond ore | 1.00 | | 1.52 |
| redstone ore | 4.50 | | 6.77 |
| wheat | 1.00 | 1.05 | 1.50 |
| carrots | 3.74 | | 5.52 |
| cow, beef | 1.98 | 2.09 | 3.02 |
| oak leaves, apples | 0.005 | | 0.050 |

- Max health as a survivalist: 20 / 20 / 21 / 22 / 24 at levels 1 / 2 / 3 / 5 / 10; 20 as a miner, a farmer or without a role.
- A player next to a level 10 bot gets vanilla drops, a miner gets no extra crops, silk touch gives exactly one ore, unripe carrots give exactly one, and another player can't set the trigger.

Played with the real bot (`npm run eval -- --suite perks`), one run each, all three pass:

- **perks.miner_ore:** 16 raw iron from 12 ore at level 10 (an earlier run: 17 from 11), exactly the 16 it was asked for handed over, XP for the request; asked for its level it said "I'm miner level 10, which gives me a 50% chance of double ore drops"; the perk went with the role.
- **perks.level_up:** level 2 after a finished request, on the server too, and one line about it. The news waits until the bot is done talking about the job: together with it, it was left out.
- **perks.hearts:** healed to 24, backed off from a zombie at 7 health, 24 again after dying.

Existing behaviour with level 10 in every role, one run each, all three pass: `role.food_hunt`, `farmer.harvest` (harvest stored, field replanted, the player's chest untouched) and `miner.pickaxes` (down, home to unload, back to the bottom). These ran just before the last small change (when the bot tells about a level).

## Limits

- Standing AFK near a working bot earns XP as well.
- The server runs in offline mode: somebody who joins under a bot's name has its perks. The whitelist is the guard against that, as for everything else.
- Another datapack that changes the same loot tables replaces these, or the other way round.
- One bot was tested. The pack handles several (scores are per player), but several bots at once are untested, as for the roles themselves.
- A bot taken out of `config/bots.yml` keeps its last perk until its scores are cleared (`scoreboard players reset <name>`). Switch its role off first.
