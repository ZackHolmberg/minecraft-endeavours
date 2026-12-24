# Jobs, planner & builder

Reference for v2's execution layer: the goal planner (`src/planner/`), the job runner and step executors (`src/jobs/`), and the blueprint builder (`src/build/`). Architecture context: [ARCHITECTURE.md](ARCHITECTURE.md) *Jobs*. Tool params/messages: [SKILLS.md](SKILLS.md). History: [v2/DECISIONS.md](v2/DECISIONS.md) D9, D10, D14, D15; [v2/PLANNER.md](v2/PLANNER.md) is the original design note.

## Lifecycle

```
Haiku task ── achieve | build | followPlayer | surviveNight ──► JobRunner.start*  (plans/prepares, persists job.json, returns at once)
                                                                      │  background loop, one active job per bot
                                                       steps ─► postcondition ─► (fail ─► recovery ladder) ─► next step
                                                                      ▼
                          job_end ─► formatJobEvent ─► NpcAgent.pushJobEvent ─► fresh Haiku task ("[job finished] …" / "[job failed] …")
```

- **One active job per bot.** Starting a job replaces the running one. A running job is shown to every new task as `# Current job` (goals, progress, requester); an ended one for 2 min.
- **Job statuses:** `running done failed cancelled interrupted`. `cancelled` (player stop, `cancelJob`, replacement, death) and `interrupted` (disconnect, orchestrator restart) queue **no** event; `done`/`failed` do.
- **Persistence:** `data/orchestrator/memory/<bot>/job.json`. On boot a `running` job becomes `interrupted`; it is never auto-resumed. Scaffold blocks a crashed build left are reclaimed ~5 s after spawn.
- **Caps:** job 30 min (`JOB_MAX_MS`, one deadline across a build's phases); follow 30 min; per-step timeouts below. A cancel waits <=35 s for the in-flight step.
- **Auto-cancel:** any Haiku tool call outside the exempt set cancels the running job first and prefixes the result "your running job ... was cancelled". Exempt: `say whisper observeSurroundings checkInventory remember setTaskQueue advanceTaskQueue achieve build surviveNight find inspect planRoute cancelJob setRole`. A running role chore ends silently, without that prefix.
- **Hooking:** `jobs/wire.ts` builds the runner for a connection (deps: world view, executors, explorer, relocator, build/deliver/follow/night deps, persistence, telemetry, ledger callbacks, the cancellation subscription) and registers the job-requester routing probe. It imports the agent; nothing else under `jobs/` may. An unwired dep (e.g. `night`) is only caught live: no wire-level test exists.

### Job event texts (`describe.ts`)
- achieve done: `[job finished] achieve iron_pickaxe x1 — done in 4m12s (requested by Alex — tell them). The items are in your inventory (crafted, not placed)...` (the note stops Haiku claiming it placed something).
- build done: `... — done in 26s, 57/57 blocks placed`; night: `survived the night — <detail>`; deliver: `handed over in ...`.
- failed: `[job failed] <goals> — failure: <kind> — <detail>; remaining plan: a → b → ...` (builds omit the plan). Follow: see below.

## Planner (`src/planner/`, pure, no bot)

`plan(goals, view, {maxSteps = 200}) → Plan { goals, steps, rawNeeds, unresolved[], summary }`. CLI for eyeballing: `npx tsx src/planner/cli.ts iron_pickaxe 1 --inv oak_log=3 --near coal_ore=10,oak_log=5 [--stations table,furnace] [--chest iron_ingot=3] [--creative] [--json]`.

**Goal:** `{ item, count }` = end up holding at least `count`. **Tags** (`knowledge/tags.ts`): `#log` (overworld logs, not bamboo), `#planks`, `#wool` (needs sheep: unplannable unless held), `#stone_tool_material` (cobblestone / cobbled_deepslate / blackstone), `#coal` (coal/charcoal), `#sand`. `Planner.resolveGoals` resolves a tag first from held members (largest stack first), then the member cheapest to *get* now (in view, craftable from what's held; avoided blocks excluded; ties: owned, then default species order). `Plan.goals` is always concrete; the runner keeps the asked tags as `Job.generic` and re-plans from them (species re-chosen each time); `Job.goals` is the latest concrete resolution (what `deliverTo` hands over).

**WorldView** (`planner/types.ts`, built by `jobs/world-view.ts`, ~0.7-1.4 s per build, at start and each re-plan): inventory incl. armor/offhand, `gameMode`, `nearbyBlocks` {type: {count, nearest}} (per-type `findBlocks` over logs/stone/ores/sand/gravel + blocks of a first-pass plan; radius 48, 96/160 when widened; logs carry the felling score, unfellable species +60), `stations` (<=32 blocks), `containers` (from `world.json`), `position`, `dimension`, `avoidBlocks`, optional `sightings` (unused).

**Resolution order for `have(item, n)`, first viable source wins:** inventory -> known container (withdraw) -> craft (recurse on ingredients) -> smelt (recurse on input + fuel + furnace) -> gather (blocks whose drops yield it; recurse on the minimum tool) -> `unresolved`. Phase A picks a method per item node (cycle/depth guarded; recipe variants ranked owned > in view (recursive cost) > default species oak; an ingredient held in too small a number counts as what getting more of it costs); phase B propagates demand consumers-first (sum of consumption, max of held tool/goal), then emits steps dependencies-first. Shared resources are counted once; crafts are `ceil` with leftovers tracked; tools/stations are acquired once; an owned higher-tier tool satisfies lower requirements.

**Behaviour rules worth knowing**
- Tools: owned tool satisfies a block iff it is in that block's `harvestTools` (golden mines like wood; copper like stone). Otherwise acquire the cheapest of wooden -> stone -> iron -> diamond -> netherite (gold/copper only if already owned). `gather.tool` = minimum tool name.
- Stations: `place_station` only if `view.stations` says none nearby; furnace = 8 cobblestone + table.
- Fuel (`chooseFuel`): owned coal/charcoal > coal if coal ore in view > owned planks/wood > logs in view > oak_log default; planks beat logs per smelt-count (1 log = 4 planks = 6 smelts). Fuel gathers fold into the log gather.
- `searchHint` (`{kind: "surface"|"underground", yRange}`) is set only when no source is in `nearbyBlocks`: ores get `underground` + the `ORE_BANDS` search window (coal 48-112, iron -16..48, copper 32-64, gold -48..-8, diamond/redstone -64..-48, lapis -16..16, emerald 100-236); everything else `surface`.
- **Requirement vs speed-up tools.** A *requirement* is a tool without which the work yields nothing (a pickaxe for stone and ores, from `harvestTools`; a hoe to till): the rules above plan it, or the plan is unresolved. A *speed-up* only makes the work faster (an axe for logs, a pickaxe for tunnelling, a shovel for sand): `withSpeedups` decides those by cost.
- **Speed-up tools before a pile of work** (`withSpeedups`, generalised from the old axe-only rule; cost model `planner/speedup.ts`). For each kind (pickaxe >= 8 blocks of work, axe >= 6 logs, shovel >= 16) it tries "make a stone, else wooden, tool of that kind first" when that beats the best tool the bag holds or the plan makes, and keeps it when the whole plan gets >= 3 s faster. `planSeconds` prices every gather with the tool held at that step (vanilla dig time: speed / hardness / 30 or 100 per tick, so stone 7.5 s by hand, 1.15 wooden, 0.6 stone pickaxe; logs 3 / 1.5 / 0.75), plus walk/pickup per item and 0.8 s per craft or placement. An `underground` search hint adds the staircase it will probably dig (2 cells per block of depth to the band's middle + 40 rake cells; stone above Y 0, deepslate below), unless `PlanOptions.bounded` (role chores on a leash: no exploring, see v2/SURVIVALIST.md). A speed-up never searches (its gathers must be in view), adds <= 6 gathered items, and never needs a tool of another kind (no wooden pickaxe just to reach a stone axe). Examples: 64 cobblestone from nothing gets a stone pickaxe, 10 don't; 64 sand gets a wooden shovel; 20 logs get a wooden axe (from an empty bag the axe pays from ~12 logs, with planks and a table at hand from 6). The main plan is re-made from the inventory the prefix leaves. After a step failed, the job's re-plans leave speed-ups out (`PlanOptions.speedups: false`), so an optional tool never costs a job its goal.
- Variants: bamboo is penalised for sticks/planks (+6); static per item, so species can't mix within a plan. Avoided blocks (`avoidBlocks`) count as not in view and are used only if nothing else can supply the item; held logs of an avoided species cost 2.
- bread needs a table; wheat is gathered only if mature `wheat` crop blocks are in view, else unresolved ("needs a farm"). wheat_seeds come from short grass / tall grass / ferns (`knowledge/drops.ts`: minecraft-data lists no drops for grass; all drop seeds 1 in 8); `mineBlocks` counts the seeds, not the grass broken, and stops after 3x the expected breaks. torch: coal (owned/in view) else charcoal via smelting logs else coal with an underground hint.
- Creative: empty steps, summary "creative: use getItems".
- **Unresolved** reasons are tagged `unknown_item: not_obtainable: no_source: missing_tool: station_unavailable:` (`kindFromUnresolved` maps them to `FailureKind`). `achieve` refuses to start on any unresolved leaf; the rest of the partial plan is still reported.
- **Hunting** (`knowledge/mobs.ts`, step `hunt {item, count, mobs}`): beef, leather, porkchop, mutton, chicken, feather, rabbit and the like come from farm animals in view (`WorldView.nearbyMobs`, counted by `skills/hunting.ts`). Never a named, leashed, boated, baby or fenced-in animal, nor one in water, and two grown ones of a kind are always left within 48 blocks. None in view = `no_source`; it does not search. Cooking goes through the normal `smelt` step.
- **Not modelled:** hostile mob drops (string, gunpowder, bones), trading, fishing, farming/bonemeal, blast furnace/smoker/stonecutter/smithing/brewing, enchanting, dye cycles, buckets, silk touch/fortune, Nether/End routing (blocks of another dimension are unresolved), netherite. Item names must be exact minecraft-data names (the `achieve` tool adds did-you-mean).
- Knowledge tables (`knowledge/`): `smelting` (furnace rules), `fuel` (burn units; coal 8, wood 1.5, ...), `tools` (tiers, ladder), `ores` (1.21 Y-bands, block dimension, crop override), `wood` (12 families), `stations`, `tags`, `drops` (chance drops minecraft-data leaves out). `recipes.ts` is the minecraft-data adapter (cached per `MC_VERSION`; a recipe needs a table iff its shape is wider/taller than 2 or has >4 shapeless inputs).

## Job kinds

| Kind | Started by | Fields | Ends |
|---|---|---|---|
| `achieve` | `achieve({goals, deliverTo?})` | `goals`, `generic?`, `plan`, `stepIndex`, `replans`, `deliverTo?` | goals met (verified by a fresh re-plan returning empty), failure, cancel |
| `build` | `build(...)`, `surviveNight(...)` | `build: BuildState` (blueprint, params, anchor, origin/facing, phase `materials|building|holding`, placed/total, `hold?: "night"`, `holdMode`, `pocket?`) | blueprint verified, failure, cancel |
| `follow` | `followPlayer` | `follow: {player, dist}` | stop, cancel, replacement, non-exempt tool, failure, 30-min cap |
| `chore` | the role controller only (`runner.startChore`) | `chore: {label}` | see *Role chores* |
| `find` | `find` | `find: {block, blocks, action, count, origin?, found?, result?}` | located + acted, `no_source` / `missing_tool` failure, stop, cancel, 10-min cap |

Common: `id`, `status`, `requestedBy` (conversation partner), `startedAt/endedAt`, `progress` (one-liner for the context), `failure`, `exhausted`, `relocations`, `scaffolds[]`.

`achieve` refusals (returned as `ok:false`, no job): creative without `deliverTo`; `deliverTo` player not in sight; unknown item/tag (with did-you-mean); operator item with `deliverTo` (denylist, see SKILLS `getItems`); goal-ledger refusal; unresolved plan; goals already satisfied. Hand-over amounts are clamped to 2 stacks (4 for unstackables) with a note.

## Step executors (`jobs/steps/`)

Each executes one planner step through the v1 skill via `runSkill` (telemetry, cancel reset, current tool, action log), checks a **postcondition against a baseline captured once per episode** (retries after partial progress don't overshoot), and maps the skill's message to a `FailureKind` (`classify.ts`, regexes over real skill messages; specific causes first).

| Step | Skill | Postcondition | Timeout |
|---|---|---|---|
| `gather` | `mineBlocks` (natural source blocks first: `stone` before `cobblestone`), loops while it gains items, <=4 attempts, caps 128/call | inventory count of `item` >= baseline + count | `min(15 min, 4 min + 20 s x count)`; **no-progress watchdog**: no inventory increase (any item) for 60 s (`GATHER_NO_PROGRESS_MS`) stops the step and fails it `unreachable` + `stalled` |
| `craft` | `craft` (finds/places its own table for 3x3) | inventory delta (`settleCount` waits <=3 s for the lagging client) | 2 min |
| `smelt` | `smelt` (chunks to 64; checks `furnace.fuel > 0`) | output delta | `60 s + 12 s x count` |
| `withdraw` | `withdrawFromChest` | inventory delta | 2 min |
| `place_station` | `placeBlock` near the work area | block present in the world | 1 min |
| `build` phases | `Builder` (`steps/build.ts`) | blueprint cells match the world | 14 min per attempt, <=3 attempts |
| `deliver` | `giveItemsTo` (+ `getItems` in creative) | see Hand-over | 2 min |

A timeout first stops cooperatively, then abandons a skill that ignores it after 20 s. A gather reporting positions it gave up on (`state.unreachablePositions`) feeds the exhausted-area memory.

## FailureKinds

| Kind | Meaning | Typical source |
|---|---|---|
| `no_source` | nothing to gather/withdraw in range | "no X within N blocks" |
| `unreachable` | seen but no path / drops unpickable / dig failed | gather, follow lost/stuck, hand-over |
| `missing_tool` | tool needed, not obtainable | "no pickaxe in inventory", lost tool |
| `missing_input` | craft/smelt inputs absent (plan drifted) | postcondition miss |
| `station_unavailable` | can't find/place table or furnace | craft/smelt |
| `inventory_full` | no fix by recovery | gather |
| `cancelled` / `died` | player stop, replacement / death | recovery `cancel` rung |
| `timeout` | step or job cap | runner |
| `hostile` | aborted for danger | melee guard |
| `no_site` | no suitable level natural spot near the requester | build `prepare` |
| `build_incomplete` | some blueprint blocks could not be placed | build |
| `unknown_item` / `not_obtainable` | name not in minecraft-data / no planner source | planner (no recovery) |
| `internal` | bug/exception | any |

## Recovery ladder (`recovery.ts`, pure `decideRecovery`)

Per step **episode** (keyed by `op|item|count|blocks`): `fails`, `radiusIdx`, `retried`, `replanned`, `explores`, `baseline`. Decision order for a failure:

0. A gather ended by the **no-progress watchdog** (`failure.stalled`; the runner polls the inventory every 2 s while the step runs, so the 400 s cap no longer pre-empts the ladder: live `t2.coal` died at the cap with 0 recovery rungs) is never retried in place; ores `relocate` at once (any number of dead positions), logs fall to the avoid/re-plan rungs.
1. `cancelled`/`died` -> `cancel`. `unknown_item not_obtainable inventory_full` -> `fail` immediately.
2. `no_source`: gather with no `searchHint` -> re-plan once (stale view); else **widen** the scan (`SCAN_RADII` 64 -> 96 -> 160); then **explore** (<=`MAX_EXPLORES` 2) if a hint exists; else fail ("no X within R blocks after exploring"). Non-gather: re-plan once, else fail.
3. `unreachable` gather with >= `RELOCATE_MIN_POSITIONS` (3) dead positions and not a log step, relocations left (`MAX_RELOCATIONS` 2/job) -> **relocate**.
4. `unreachable` gather with `failure.avoid` (block types) -> **re-plan now** with them in `WorldView.avoidBlocks` (another species/source). Avoid lists accumulate per job.
5. Transient (`unreachable timeout internal hostile station_unavailable`) first time -> **retry** once.
6. `unreachable` gather after a re-plan with a hint -> explore.
7. `unreachable missing_tool missing_input station_unavailable` -> **re-plan** from the live inventory (once per episode, `MAX_REPLANS` 5/job).
8. Otherwise `fail` with the failure + remaining plan.

**Exhausted areas** (`exhausted.ts`, persisted): positions a gather gave up on plus one circular region (centroid, radius +24, vertical band +-20) per failure; later gathers/scans skip everything matching inside, and after a write-off ore touching water/lava is shunned (`withDryOres`).
**Relocate** (`explore.ts` `rankRelocations` + `Explorer.relocate`): 16 bearings x 56/72/90 blocks, dropping wet/lava/unloaded/excluded/beyond 250 from the start; scores dry path, away from the exhausted area, ~64 blocks, level; hops of 20, next bearing when blocked, stops early once an un-excluded target is within 32 and >= 48 blocks out; 4-min box, no return trip. Then the runner re-plans from the new spot.
**Explore** (hand-rolled digging, per-cell checks: natural whitelist, no water/lava in any of 6 neighbours, structure guard, solid non-magma floor, no pits; no torches; only digs down): surface = square spiral legs 40,40,80,80,120,120 in 20-block hops with re-scan (<=6 legs, 6 min); underground = 3-cell staircase (never straight down) to the hint window's mid Y, then a rake of 2-high tunnels (24 long, 3 apart), re-scan every 3 cells within 10 blocks (<=140 cells, 10 min). Each dig equips the fastest held tool and may take 2x its expected `digTime` + 2 s (15-45 s; `digTimeoutFor`): the old flat 15 s failed every bare-handed deepslate cell.

## Loop guards

- `GoalFailureLedger`: the same goal set (tags included) failing `LEDGER_MAX_FAILURES` 2 times within 30 min makes `achieve` refuse ("not started: this same goal already failed ... tell the player what's blocking, ask for help") until a player speaks. A success wipes it; a failed hand-over (`unreachable`) is not a goal failure. Follow and build jobs are not goal-keyed.
- `BuildFailureLedger`: failures per blueprint + place (within 16 blocks of anchor/origin): two in 30 min refuse the build; unfinished structures (placed < total, 2 h TTL) are remembered so the next `build` **resumes onto them** (stored origin/facing/params); a player's chat clears failure counts but keeps the structures.
- `JobEventLimiter`: <=3 synthetic job events per 10 min (a dropped event is logged).
- Reservations: `planReservations` reserves step outputs, every ingredient of every recipe variant, smelt input/fuel, raw needs, goals (and a build's materials/tools) for the job; set at start and each re-plan, cleared at finish. `pickFiller` (escape pillaring) skips reserved items and prefers dirt/netherrack/cobbled_deepslate/andesite/diorite/granite/tuff before cobblestone/stone/blackstone.

## Builder (`src/build/` pure + `jobs/steps/build.ts`)

**Blueprints** (relative cells; `y=0` standing level, `y=-1` ground; rotated to `facing` = door side toward the anchor):

| Blueprint | Params (clamped) | Geometry |
|---|---|---|
| `house` | `width` 5-9 (5), `depth` 5-9 (5), `height` 3-4 (3; rows incl. roof, so 3 = 2-high interior), `wall` (default: planks held, else oak), `roof` (= wall), `floor?`, `door` (true), `windows` 0-8 (2, glass only if held) | ring walls, door gap with the door placed last, flat full-footprint roof |
| `portal` | none | 4x5 frame, corners omitted = 10 obsidian, then ignite (needs `flint_and_steel`) |
| `farm` | `size` 3-9 (5); `water` decided by the site | till all cells, centre `water` (needs bucket) or existing water within 4 of every cell, `plant` seeds (>= min(9, cells), cap 9 seeds); needs a hoe + seeds |
| `shelter` (internal, `surviveNight` hut) | `wall` (dirt), `door` (false) | `house` geometry fixed at 5x5 (3x3 interior), 2 high, full roof, no windows; no door = the 2-high doorway is plugged with 2 wall blocks from inside |
| `structure` | `design` (persisted, normalised): body 7-31 x 7-31, 1-3 storeys, roof, wings, towers, entrance, windows, lights, materials | composable masses, see *Structures* below |
| `pixelart` (`pixelArt` tool) | `design` (persisted: palette + row strings, w x h, `wall`/`flat`, title/credit) | wall: 1 thick, image top = highest y; flat: one layer at standing level. Cells read correctly from the facing side for all four facings (`orient` only rotates). Transparent cells place nothing |

**Pipeline** (`prepare` -> `runBuildJob`): `findSite` (radius 20; nearest footprint to the anchor = requester else bot; natural ground level within 1 (farm exact/tillable); only replaceables above (cleared); 1-block foundation; no crafted block in the margin ring; requester never within footprint+1; trees are obstacles) -> materials (consumed items, hoe/door substitutes, glass skipped without stock; the gap goes through the normal planner/ladder **inside the same job**; creative: `getItems`) -> `Builder`: clear replaceables, acquire scaffold dirt itself (`selfSupply`), place bottom-up nearest-first (`planOrder`; unsupported cells get a scaffold chain <=3, never inside blueprint/`clear` cells, removed as soon as unneeded; the portal needs one reusable block), survival pre-positions on `standSpots` (reach 4.0, never inside a cell to fill), `stepOutside` leaves through the gap before the door, door last, then till/water/plant/ignite -> `judge` = blueprint cells matching the world (the door's upper half is invisible to the client: counted as done). Up to 3 attempts (each resumes, skipping finished cells); site re-picked once after gathering, fixed once placing starts. A placement the server refuses is only retried by the next attempt (a benchmark build ended 80/82; see ROADMAP). Telemetry step ops `clear layer scaffold light build`; `job_end.placed/total`.
**Failure texts:** `no_site` ("no spot for the house: <reason>. Ask the player where, or try another area."), `build_incomplete`, ledger refusals as above.
**Reflex coexistence:** the Builder owns its hands; `melee-guard.ts` fights a mob within 3.4 blocks between actions; `build` is in the swing reflex's skip list.

### Structures (`src/build/structure.ts`, D24)

`build({ blueprint: "structure", params: { design } })`: Haiku picks parts and materials, code places every block (design note `v2/reports/structure-build.md`).
- **Model:** each part is a rectangular *mass* with storeys of 4 rows (slab at `4k`, walls `4k+1..4k+3`, ceiling at `4F`). Body + `wings` (left/right/back, centred on that side) + corner `towers` (centred on the corner, `floors + extraFloors`). Per storey the footprint is the union of the masses tall enough; only its boundary is wall, so parts open into each other. Slab edges and wall corners use `trim`/`pillar`; windows are optional glass on a centred pattern along each straight run (never at corners, beside the entrance or behind stairs); torches on a 5-grid (optional). Full-block staircases along the back wall join the storeys (alternating sides, 3 steps + a hole in the slab above). Double or single door centred in the front; `porch` = 3-deep slab, columns at the outer corners, a flat roof at the first slab level.
- **Roofs** per mass on its ceiling: `flat` = trim parapet; `gable` (ridge along the longer side, single-layer stepped rows held up by the gable end walls) / `hip` (rows one cell deeper, each resting on the one below); 1-block eaves; roof cells inside a taller part are dropped. `roofMaxRise` stretches the steps so the roof has at most that many rows.
- **Survival** (fixed at start): every block must be within reach 4.0 of a walkable cell (`structure.test.ts` checks it with a walk BFS): roofs max 2 rows, gables built hipped, no eaves, towers at the roof line (size <= 5); interior stairs make every storey walkable. Refused up front if the blocks don't fit the inventory at once or the gap to gather exceeds 256.
- **Site:** radius `max(24, size/2 + 16)` (<= 64), ground slope up to 3 filled with `foundation` (stone_bricks creative / cobblestone survival) down to 5 deep; a flying requester's anchor is snapped to the ground below. Creative materials come just in time (`creativeBatch`, as pixel art). Job cap 60 min, 40 min per build attempt; an unfinished one resumes only for the same design.

### Pixel art (`src/pixelart/`, D20)

`pixelArt` tool (`skill.ts`) -> image -> `convert.ts` -> `design.ts` (validated, persisted in `BuildState.params.design`) -> the `pixelart` blueprint (`build/blueprints.ts`) -> the normal build job. Haiku chooses source/width/scale/palette; code does the rest.
- **Pipeline:** `worker.ts` (child) fetches + decodes with sharp (`decode.ts`: sniff, `limitInputPixels` 25 MP, first frame, transparent margins cropped, `lanczos3`/`nearest` resize) -> RGBA of the grid + a <=192 px probe. `convert.ts` picks the dominant colours from the probe's FLAT pixels (edges are anti-aliasing blends), k-means in Lab, maps each to the nearest block of one family (`palette.json`: averaged 1.21.9 textures, numbers only, regenerated by `gen-palette.ts`), assigns every grid pixel to the nearest of those (optional Floyd-Steinberg).
- **Sources:** `wikimedia.ts` (Commons search -> File -> server-rendered ~500 px thumb; free licences first, English Wikipedia files as last resort; licence/credit/page link recorded and shown to the player) or a pasted https URL.
- **Security:** `netguard.ts` (https/443 only, no credentials, no IP literals in any spelling, local names refused; resolved IPv4/IPv6 checked against loopback/private/link-local/CGNAT/multicast/reserved/mapped/NAT64/6to4, anything but 2000::/3 for v6) + `safe-fetch.ts` (connect to the validated address = no DNS rebinding, manual redirects max 3 re-validated per hop, 10 s, 5 MB streamed cap, identity encoding, fixed headers with a descriptive UA and no contact e-mail) + `source.ts` (the whole fetch/decode runs in a forked child: 256 MB heap, env stripped to PATH/HOME/NODE_ENV, 25 s hard kill; the bot never touches untrusted bytes). Web metadata is reduced to plain text before it reaches the model or the job summary. 3 fetches per player per 10 min, one at a time.
- **Builder specifics:** site search stands a wall back from the requester (`pixelSiteTuning`: ~0.4 x its size) with a wider radius; `planOrder` handles thousands of cells per layer; creative materials are fetched just in time per colour (`Builder.creativeBatch`: what is left of that colour, never more than the free slots allow once the other colours have a slot each); the same picture resumes onto an unfinished one, a different picture starts fresh (`runner.startBuildInner`). Survival: only with the blocks already held, walls <=4 rows (the Builder walks, it doesn't tower).
- **Caps vs time:** 6000 blocks is the design cap; the 30 min job cap (~0.5 s/block creative) fits roughly 3000.

### Hand-over (`deliverTo`, `steps/deliver.ts`)

Counting starts at the toss (`giveItemsTo` option `onToss`), not when the step starts: on the walk to the player the bot may dig, and cobblestone or dirt picked up then is neither "the goods coming back" nor a short toss.
After the goals are met (or already held; creative: `getItems` first), `giveItemsTo` walks to the player and tosses. The postcondition is read from the world: inventory fell by the goal counts AND the item entities **this toss created** (tracked by entity id) were picked up (`playerCollect`, or vanishing near the player within 10 s) AND nothing came back. The player must be in sight; the message reports which evidence held. Operator items are refused.

## Follow job (`followPlayer`)

`followPlayer` starts a `follow` job and returns, so chat during the follow gets its own fresh Haiku task (`say`/`whisper` are exempt) and the follow keeps running. Executor `steps/follow.ts`: 250 ms loop, dynamic `GoalFollow` (re-issued after a reflex such as surfacing drops it), idle look at the player; same Movements as `goTo`; runs **outside `runSkill`** (no current-tool slot) so auto-eat/defend/surfacing see an idle bot. Pure `FollowTracker` (`follow.ts`): entity gone but `bot.players[name]` present -> after a 1 s debounce walk to the last known position, then 8 and 20 blocks ahead along their last heading (3 s window); back in view -> follow again. Fails (`[job failed]`, kind `unreachable`) after 45 s without re-acquisition, 3 s after the player left the list, or 40 s visible-but-not-closer (no path). Defaults: `dist` 3 (1-16). Ends `done` after 30 min (`[job finished] ... (time limit)`). The requester's un-named chat routes to the bot (`job-requester`); `# Current job` shows `following <player> (Ns)`. Without a runner (legacy backends) the old blocking skill runs.

**Creative flight (live polish C).** In creative the job flies after a flying player: a `FlightGate` (pure, `follow.ts`) takes off once the player has been airborne (server `onGround` false and nothing solid/liquid within 3 blocks under their feet) for 1.2 s and lands after 1.5 s supported. Airborne, the loop runs at 50 ms and `flyFollowTick` (`skills/flight.ts`) steps the bot 0.5 blocks toward the point `dist` short of the player, **only into free body volume** (straight, else same-height slide, per-axis, then up over the obstacle; never forever up); no closer for 6 s => lands and walks for 20 s. Lost sight => lands and runs the normal search. Job end/stop lands. Survival never flies. `goTo` in creative flies trips >= 48 blocks horizontally in <= 4 hops of <= 80 blocks at hover height over the terrain (`flyLongTrip`, each hop a verified-clear route; unloaded chunks / blocked lines fall back to walking), then walks/stands the rest.

## Find job (`find`)

`find({block, action: "point"|"mine"|"report", count?})` -> `find` job (`steps/find.ts`, pure parts in `find.ts`, geometry in `Explorer` of `explore.ts`). One `runSkill("find")` (reflexes stay off mid-dig), hard cap 10 min (`FIND_MAX_MS`; the search stops 30 s earlier), <= 250 blocks from where it began, works in creative. Loop: **known** (world.json pois of that block beyond the loaded chunks are walked toward) -> **scan** (`findBlocks` over the loaded chunks, radius 128: buried ore is visible; ranked by walk + 4 per block of digging down; lava-adjacent ore skipped, water-adjacent last) -> approach: exposed or shallow = `navigate` (GoalNear 2), buried and >= 4 below = `Explorer.tunnelToward` (player-like staircase, never straight down; when the target is nearer in plan than deep, the stairs first run away so the descent fits; same per-cell safety checks as explore; stops 3 blocks from the block's centre without digging it) -> **explore** when nothing is known: deep ores (`planFind`: ore band `best` <= Y40: iron, gold, diamond, redstone, lapis) = `Explorer.underground` (staircase to the Y band + branch tunnel, found-radius 48), everything else = `surface` spiral; **relocate** first when no stone/deepslate/andesite... lies within 32 blocks (a lake or beach: "no stone within 32 blocks"), and after an empty search. On success: `point` stands there (looks at it), `mine` runs `mineBlocks` for `count` (survival: needs the tool tier, else `missing_tool` with the coordinates; creative: clears, no drops), `report` returns the coordinates without walking. The find is stored as a world.json poi (type = block) for next time. Events: `[job finished] found diamond_ore at x, y, z ...` / `[job failed] find ... no_source ...` (not goal-keyed: no failure ledger; the 3 events / 10 min cap applies). Offline sim: `tunnel.sim.test.ts`; scenario `cr.find_diamonds`.

**Tool prep** (survival; `planFindTools` in `planner/plan.ts`, decided in `startFind` from one world view, ~1 s). The digging ahead is read from the view (`findToolSpec`): a deep ore out of sight = the staircase to its band (`tunnelCells`), one in view (point/mine) = about its distance in cells, a surface target or a `report` of a block in view = none. Then:
- `mine` and nothing in the bag harvests the target: the harvest tool is a **requirement** (iron -> stone pickaxe, diamond -> iron pickaxe, coal -> wooden; a stone pickaxe instead of a wooden one when there is digging and stone also harvests it). If the planner can't get it the find **refuses to start** ("mining X needs a Y and I can't get one (...)"), instead of searching for 10 minutes and failing `missing_tool`.
- otherwise, digging ahead and no fast enough pickaxe: a stone (else wooden) pickaxe is a **speed-up**, made when its plan needs no search, adds <= 6 gathered items and the digging seconds it saves beat its cost (`planSeconds`). From an empty bag a diamond search saves ~45 min of hand digging for ~1-2 min of crafting; a pickaxe is not made for an ore ~6 blocks away.
The prep steps are the job's `plan` (goal = the tool, `FindState.prep`), run by the normal plan loop and recovery ladder before the search; the search then gets its 10 minutes, less anything past the 30-min job cap (never under 3 min). The done event adds "I made a <tool> first". An optional tool that can't be made gets one retry and is then skipped (`recovery` rung `skip`): the search runs without it. A required one uses the whole ladder and ends the job if it fails.

**Tunnel start** (`Explorer.tunnelToward`): when not even the first stair step is possible (a ledge, the rim of the hole the prep just mined, liquid beside it), the bot walks 8 blocks to other ground (toward the target, then sideways, then back) and starts there, instead of writing off every ore from the same bad spot. Natural leaves may be dug (the prep often ends among trees); the structure guard still protects built hedges.

## Role chores (`src/role/`)

A standing role (`setRole`, design and limits in [v2/SURVIVALIST.md](v2/SURVIVALIST.md)) runs short jobs of kind `chore` through the same runner. Differences from a requested job: any requested job or non-exempt tool replaces a chore, a chore never replaces a requested job; not persisted, reserves nothing, no `[job finished]` / `[job failed]` event, no `job_start` / `job_end` telemetry (`role_chore` instead).

| Chore | When | What |
|---|---|---|
| `guard` | a hostile within 8 blocks of a player or the bot, 12 for one that shoots (pre-empts any other chore) | fight or, at health <= 8, fall back; 16-block engage radius from the bot, 20 for a mob that is hurting the bot itself, 24 with `GUARD_RESCUE=1` for one that is hurting a player at health <= 6. A shield in the off hand is up between blows. Runs from a drowned with a trident. Below health 12 no other chore starts while it heals |
| `return` | > 32 blocks from the group | follow the nearest member back, or walk (40-block legs, <= 9 min) to where they were last seen and search there |
| `sleep` / `inside` | a player is in bed / all players are in a building at night | sleep in a free bed (or its own, taken along again) / stand in the same room until morning |
| `pickup` | it asked for food and some lies within 16 blocks (pre-empts the chores below; after asking it waits 20 s for an answer) | walk onto it |
| `tidy` | < 6 free slots | throw out surplus its own chores brought in |
| `food` / `cook` | nothing to eat, or food <= 12 / 2+ raw meat held | hunt and cook (raw when food <= 8), then berries, then, once it has asked for food, apples from wild oak leaves |
| `gather` | next rung: stone tools, iron tools, shield, iron armor, 64 cobblestone / 16 logs / 32 dirt | plan with `bounded`, inside `role/bounds.ts` (32-block leash, 16 around a base, off buildings, <= 10 deep, only exposed ore unless the group is underground); no chests, no foreign furnaces |
| `wander` | otherwise | a natural spot 5-20 blocks from the group |

The table is the survivalist's. The **farmer** and **miner** ([v2/FARMER_MINER.md](v2/FARMER_MINER.md)) bring their own chores through the same runner: `survey` `tend` `store` `house` `furnish` `fence` `forage` `night` `home`, and `mine` `home` `store` `night`. Their `gather` / `food` chores aren't leashed to players: 48 blocks around the bot, and they may walk to look for a source.

## Night job (`surviveNight({useBed?, shelter?})`)

A `build` job with `hold: "night"`. Refuses in creative, and by day (needs time in [10500, 23500); the refusal text says night starts ~12500). Order (`holdMode`): **bed** (a bed within 32 blocks or carried, unless `useBed:false`) -> `sleepIn`, re-sleeps if woken (<=3 tries), waits for dawn; else **pocket** (`pocket.ts` `choosePocket`, started within ~1 s: `down` = dig 3 straight down (1x2 room, top dug cell is the lid) or `hill` = 2 deep into a slope (4 cells, 2-block plug); natural diggable blocks only, no ore, no sand/gravel in or above a dug cell, no water/lava within 2, no crafted block within 3, every wall/floor/roof of the resting cell solid; cheapest by dig seconds + walk; the dig must yield enough dirt/cobble to seal, or filler is carried) -> centre on the column, dig from inside out (melee guard between digs), refill the lid from inside, wait until time >= 23500 with defend/eat live, at dawn dig the lid and `pillarUpBy(3)` out (or reopen the plug); else **hut** (`shelter` blueprint, 57 blocks: 30 wall + 25 roof + 2 plug; wall = cobblestone/dirt/planks held >= 57, else dirt dug by hand; built beside the requester by the normal Builder, then enter, close the door/plug, torch in a back corner if carried, wait, leave). `shelter:"hut"` skips the pocket; a failed dig-in fails the job with that hint. Hold waits run **outside any tracked skill** so reflexes stay live; hold timeout 18 min. Reflex support: at night, idle, hostile within 6 -> equip best sword/axe (`armTick`). Event: `[job finished] survived the night — <detail>`.

## Caveats / known gaps
- Hostile mob drops, farming loops, Nether, trading are unplannable (job refuses with a reason). Planner knows nothing about enchanting/brewing.
- Explore has no torches, only digs down, ignores ore exposure, and ignores world-memory sightings. Hillside pocket, hut-after-failed-pocket, bed sleep and stone-ground pockets without a pickaxe are sim-tested only (see ROADMAP).
- Builds: house/shelter flat roof only, no interior light, plain glass windows, no farm fence/harvest; structures use full blocks only (no stairs/slabs: stepped roofs), no furniture or interior walls; portal needs 10 obsidian + flint and steel; farm centre water needs a bucket; site radius 20, slope <=1, trees never cleared; `deliverTo` infers pick-up from entities vanishing.
- A gather takes a tree's reachable bottom logs only (jungle canopy unreachable by design; no climbing/towering). Logs at the edge of reach (3+ above the floor) rank behind lower ones, and a log with no path writes off its whole tree (one failure at that height, two lower down; `treeToWriteOff`) so the batch moves on instead of failing log by log (live: 13 `no_path` failures at 3 tree clusters); the tree's positions go into the job's exhausted memory.
- `skill` telemetry from job steps can land in an overlapping Haiku task's counters; Haiku read-only tools can blank the dashboard's DOING line while a step runs.
