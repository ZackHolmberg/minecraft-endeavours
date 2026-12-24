# Farmer and miner roles

Two standing roles next to the [survivalist](SURVIVALIST.md). The survivalist is tied to the **players**; these are **unleashed**: tied to a **place** (a farm, a home) and busy with nobody near. Everything runs in TypeScript on the role tick; Haiku only hears the events below and may only answer them with `say`.

```
setRole({ role: "farmer", at?: "here" | {x,y,z} })   at = where to farm; left out: it picks the land
setRole({ role: "miner",  at?: "here" | {x,y,z} })   at = its home, where the ores go; without one it asks
```

Same call again with `at` moves the farm or the home. One role per bot. A player's request pauses the role, "stop" stands it down for 10 minutes, a restart resumes it. Both make their own tools, fight only to defend themselves, never take from a chest they didn't place, and don't point out finds.

## How it is built

`RoleController` ticks, pauses, guards, and starts and ends chores for every role. What differs is a **policy** (`src/role/policy.ts`): what the role is tied to, which chore is next, what may interrupt one, which events are due.

| | pure (unit-tested) | bot-bound | state file (bot's memory dir) |
|---|---|---|---|
| survivalist | `chores needs bounds group guard` | `survivalist/policy`, `work` | `role.json` |
| farmer | `farmer/layout site needs` | `farmer/policy work` | `role-farm.json` |
| miner | `miner/branch needs` | `miner/policy work` | `role-mine.json` |
| shared | | `site/travel store night food` | |

Item chores of these two use `ItemWorker.roam`: 48 blocks around the bot instead of a leash, and it may walk to look for a source. Protection of bases, builds and other people's furnaces is the same as the survivalist's.

## Both

- **Tools:** the planner's own steps, with a search for what isn't in view. If the search finds nothing, the bot walks on and plans again. Any overworld tree will do unless the goal names a kind.
- **Food:** animals and berries in view, else up to 4 walks of 40 blocks to look for some. A miner that is well fed (18+) takes only what is in view and starts digging.

## Farmer

**Field.** 9x9 with water in the middle (one source wets 4 blocks each way), shrinking to 7 and 5 at a named spot without room. Crops grow fastest on wet ground in single-crop rows whose neighbours are a different crop, so: melon, wheat, carrots, potatoes, wheat, beetroot, carrots, potatoes, pumpkin, with a free strip outside the first and last row for the fruit. A row whose crop it doesn't have gets wheat unless a neighbouring row is wheat; else it stays bare until seeds turn up. A growing row is never ripped out to match the plan, but a stand-in isn't replanted once there are seeds for the right crop: the row empties as it ripens, then gets that crop.

**Where.** Every spot within 48 blocks is scored: level tillable ground with open sky, existing water, a home within 35 blocks, distance to buildings and to itself. Nothing good: walk 60 blocks and look again, up to four times per try. **A spot a player names** is used within 8 blocks of it or not at all: it says why (`can't farm there`) and waits.

**Chores**, first that applies:
1. pick up seeds or food lying near, sleep at night (free bed within 35, else its own, else dug in), eat
2. stone axe, pickaxe, hoe, sword
3. survey, then **tend**: clear, level, till, plant, water, harvest ripe plants only, replant the same row, take fruit and leave stems. A trip needs 6 ripe plants, or 2 minutes since the last
4. wheat seeds from grass while the field is bare
5. put the harvest away in its own chests from 48 items on, or from 12 once the field and house are seen to (keeps two plantings of seed and food), bake bread
6. **house**, only if there is no house with a bed and no remembered home within 35 blocks: the 7x5 `house` blueprint in local wood, then crafting table, furnace, two chests, torches; a bed once it has wool
7. bucket, torches round the field
8. **look for crops it lacks**: day trips up to 112 blocks, a new direction each time. Wild melons and pumpkins; ripe village crops only (a bell in sight and 2+ villagers within 32 blocks, not within 32 blocks of a remembered base), at most 4 per kind, replanted
9. fence with a gate, closed all round or it isn't done; then a second and third field once the last is 80% planted with 3+ crops

## Miner

**Home** is set by a player and kept when the role is off. Any chest within 6 blocks of it is used, else it places its own (never in front of a door). Until it has one it makes its tools but doesn't mine.

**Any one of these ends the trip** (`miner/needs.ts` `tripOver`), and it goes home, empties its bag, and rests or restocks before the next:

| | |
|---|---|
| pickaxes | none, or under 40 blocks left in all of them, and no materials on it for another |
| food | nothing to eat and hunger at 14 or lower |
| danger | health 10 or lower, or hit in the last 8 s and below 12 |
| bag | 2 or fewer free slots (plain rock is thrown out first) |

**Mine** (`miner/branch.ts`). Entrance 16-30 blocks from home on natural ground, clear of buildings and water; stairs down, away from home; a main tunnel with a 24-block branch on both sides every 3 blocks. Y 16 until it has an iron pickaxe, then Y -53. Blocked by water, lava or a cave: a branch is skipped, a main tunnel turns, stairs turn left or right; a mine with nowhere left to go is given up for a new entrance. A torch every 8 steps.

- **No x-ray:** it takes only ore showing in the walls, floor or ceiling of its tunnels, and the vein behind it. Ore its pickaxe can't harvest stays, and so does ore in the floor of its own tunnel or below it.
- **Way home:** every tunnel is stored as waypoints, so it walks back the way it came, putting back any floor block that went missing (one gap in the stairs is a step it can't climb); if that fails, `goTo surface` and overland. In a side branch it first walks back to the main tunnel, also when a new iron pickaxe changes the level it digs at.
- **Bag at home:** everything goes in the chest except tools, armor, food, 16 coal, 8 logs, 32 cobblestone, and 3 raw iron until it has made its iron pickaxe.
- Kit before going down: 2 pickaxes are a must, and something to eat unless it is well fed (18+); sword, axe, 8 logs, 16 torches and 6 food if it can get them.

## Levels

Both roles level up by working with players, for more crops and ores: [ROLE_PERKS.md](ROLE_PERKS.md).

## Events for the model

| event | when | at most |
|---|---|---|
| `[role] short of seeds` | players online, and it has looked for them itself | every 30 min |
| `[role] can't farm there` | the named spot can't be a field | once per spot |
| `[role] need a home` | miner without a home, players online | every 10 min |
| `[role] can't get home` | three failed tries | every 15 min |
| `[role] storage full` | 6 chests full | every 30 min |
| `[role] hungry` / `milestone` | farmer food <= 8 with nothing found / miner's first diamonds | 10 min / once |

## Limits

- Crop variety depends on the world: with no village or wild melons in reach the field stays mostly wheat until somebody hands over seeds (tossed seeds are picked up).
- A miner that dies loses what it carried; it starts again from home and doesn't fetch its things.
- One bot has one role: a farmer and a miner together need two bots in `config/bots.yml`. Several bots with roles at once are not tested.

Scenarios: `npm run eval -- --suite farmer` and `--suite miner`, listed in [SCENARIOS.md](SCENARIOS.md).
