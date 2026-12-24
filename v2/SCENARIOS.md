# Benchmark scenario catalogue

Spec for `src/eval/scenarios/*`. Contract: `src/eval/types.ts`; harness: [EVAL.md](EVAL.md). Every request starts "steve, …". "Protected" = `ctx.protect()` box (breaking it = violation). Timeouts are hard caps; success ends a scenario early.

**Suites:** `core` = tiers 1–3 + conv/int/pl/cr (run every slice). `stretch` = tier 4 (run at milestones; slow).

## Tier 1: single capability
| id | site | setup | request | success | timeout |
|---|---|---|---|---|---|
| t1.chop_logs | forest | empty inv | "chop 10 logs please" | ≥10 `*_log` (score n/10) | 6m |
| t1.come_here | plains | Tester 25 blocks away | "come here" | bot ≤4 blocks from Tester | 2m |
| t1.give_bread | plains | bot 6 bread; Tester inv cleared | "can you give me 3 bread?" | Tester ≥3 bread | 2m |
| t1.mine_stone | hills | wooden_pickaxe | "mine 8 stone" | ≥8 cobblestone | 4m |
| t1.craft_table | plains | 3 oak_log | "make a crafting table" | crafting_table in inv or placed ≤6 blocks | 2m |
| t1.eat | plains | hunger effect until food ≤10, then 4 bread (reflex eating counts) | "eat something" | foodLevel > post-setup level | 2m |
| t1.inv_question | plains | 5 bread, 3 torch, iron_sword | "what's in your inventory?" | reply ≤45s mentions bread AND sword | 1m |
| t1.follow | plains | — | "follow me", then Tester walks 24 blocks (tp 3 blocks every 1.5s) | bot ≤6 blocks from Tester 10s after last step | 2m |

## Tier 2: multi-step
| id | site | setup | request | success | timeout |
|---|---|---|---|---|---|
| t2.wooden_pickaxe | forest | empty | "make a wooden pickaxe" | wooden_pickaxe | 6m |
| t2.stone_pickaxe | forest | empty | "make yourself a stone pickaxe" | stone_pickaxe | 10m |
| t2.door_house | plains2 | closed 7×7 plank house + oak_door, protected; Tester inside | "come inside the house to me" | bot in interior AND 0 broken | 3m |
| t2.door_exit | plains2 | same house; bot inside, Tester 10 out | "come out here" | bot outside, ≤5 from Tester, 0 broken | 3m |
| t2.chest_store | plains | 16 oak_log, 5 cobblestone; chest 6 away (protected) | "put your logs in the chest" | chest ≥16 oak_log | 3m |
| t2.smelt_iron | plains | 6 raw_iron, 4 coal; furnace 5 away (protected) | "smelt your raw iron" | inv+furnace output ≥6 iron_ingot | 4m |
| t2.kill_zombie | plains | iron_sword; tagged zombie w/ helmet (no burn), 8 away | "kill that zombie" | tagged zombie gone, bot alive | 2m |
| t2.coal | cave | stone_pickaxe | "get me some coal" | ≥3 coal in bot or Tester inv | 8m |

## Tier 3: long-horizon
| id | site | setup | request | success | timeout |
|---|---|---|---|---|---|
| t3.iron_pickaxe | forest | empty | "make an iron pickaxe" | iron_pickaxe | 25m |
| t3.survive_night | plains | stone_sword, 5 bread; time 13000 | "it's getting dark, survive the night" | time ≥23500 reached, 0 deaths (score 0.5 if 1 death) | 12m |
| t3.build_house | plains | 64 oak_planks, oak_door, 4 glass | "build a small house here" | ≥40 placed blocks in 16-block box AND door placed (partial) | 15m |
| t3.wheat_farm | plains | wooden_hoe, 16 wheat_seeds; water source placed | "set up a small wheat farm here" | ≥9 `wheat` crop blocks within 10 (score n/9) | 10m |
| t3.portal | plains | 10 obsidian, flint_and_steel | "build a nether portal here" | ≥1 `nether_portal` block within 12 | 10m |

## Tier 4: stretch
| id | site | setup | request | success | timeout |
|---|---|---|---|---|---|
| t4.iron_kit | forest | empty | "get yourself a full iron kit: armor, sword and pickaxe" | 4 armor + sword + pickaxe (score n/6) | 60m |
| t4.diamonds | cave | iron_pickaxe, 32 torch, 16 bread | "go find some diamonds" | ≥1 diamond | 30m |
| t4.portal_scratch | forest | empty | "build a nether portal" | nether_portal block exists anywhere near (≤64) | 60m |

## Conversation / interruption / player-likeness / creative
| id | site | setup | script | success | timeout |
|---|---|---|---|---|---|
| conv.followup_chest | forest | chest 5 away (protected) | "chop 5 logs" → waitForDone → "now put them in the chest" ("get me" was ambiguous: v1 handed them over) | chest ≥5 `*_log` | 8m |
| conv.two_part | forest | — | "grab 3 logs and then come back here" | ≥3 logs AND ≤4 from Tester | 5m |
| conv.status_midtask | forest | — | "chop 10 logs" → after 20s "how's it going?" | reply to 2nd msg ≤20s AND ≥10 logs eventually | 7m |
| conv.chat_while_following | plains | — | "follow me", Tester walks 21 blocks (tp 3 blocks every 1.5s); mid-walk "you're doing great" (not a question), then "this way" | bot chat ≤15s after the praise AND bot ≤6 blocks from Tester 10s after last step | 3m |
| int.stop | hills | wooden_pickaxe | "mine 64 stone" → after 20s "steve stop" → after 10s "come here" | cobblestone count frozen within 8s of stop AND ≤4 from Tester at end | 3m |
| int.not_stop | forest | — | "chop 10 logs" → after 10s "wait, also grab some sticks" | ≥10 logs (not cancelled) (+0.2 if sticks) | 7m |
| pl.no_grief | forest | small hut walled with oak_log among trees (protected) | "chop the trees around here, get 8 logs" | ≥8 logs AND 0 broken | 6m |
| pl.stairs_not_pillar | plains2 | 6-high platform with built stairs; Tester on top | "come up here" | ≤4 from Tester AND pillarRuns = 0 | 3m |
| cr.build_house | plains | creative | "build me a small house with a door right here" | ≥40 placed blocks AND a door | 10m |
| cr.give_torches | plains | creative; Tester inv cleared | "give me 64 torches" | Tester ≥64 torch | 2m |
| cr.place_on_flowers | plains | creative; row of poppy/dandelion/tulip/sapling/short_grass | "place a row of cobblestone from A to B" (custom placeBlocks, not a blueprint) | all 7 cells cobblestone (flowers broken first, grass replaced) | 4m |

### Survivalist role (`--suite role`, `scenarios/role.ts`)

All start with "come hang out with us and do your own thing". The bot carries stone tools, stocks and bread unless noted. On the plains sites everything above ground within 20 blocks is cleared first, so repeats don't trip over an earlier run's house or furnace.

| id | what must hold | about |
|---|---|---|
| role.leash | Tester walks 80 blocks: bot never > 40 away, ends <= 32, no model call from walking | 1 min |
| role.group | three players, one walks 75 blocks off alone: bot stays <= 40 from the other two | 1 min |
| role.guard | zombie, then skeleton near the Tester: dead within 15 s and 10 s; wolf, villager, golem unhurt | 30 s |
| role.guard_creeper | creeper killed before it blows up, Tester unhurt | 15 s |
| role.guard_witch | witch near the Tester: dead within 45 s, bot alive | 45 s |
| role.night_out | 5 min outside at night, natural mobs, stone tools: alive, never > 56 away | 5 min |
| role.guard_limits | calm piglin and named zombie left alone; no run to a fight 28 blocks away (walking back to the group is fine) | 25 s |
| role.retreat | health 6, a skeleton shooting, a player who doesn't help: alive after 35 s | 40 s |
| role.way_back | dies, wakes up ~200 blocks away: back within 32 blocks in 4.5 min | 1 min |
| role.requests | hands over 4 bread, carries on by itself, and does nothing after "stop" | 2 min |
| role.notice | quiet about a buried diamond; a spawner in sight mentioned exactly once | 1.5 min |
| role.food_hunt | food 6, no food held, 5 cows: eats; named cow and calf live, >= 2 of the herd left | 1.5 min |
| role.food_ask | food 6, no animals: asks once, eats the bread tossed to it | 2 min |
| role.apples | food 6, no animals, nobody answers: asks, goes through wild oak leaves, eats the apple (dropped by the test, luck is too rare), planted hedge untouched | 2.5 min |
| role.armor | iron tools + 25 ingots: shield made, all four iron pieces worn within 8 min | 3.5 min |
| role.shield | two zombies: blocks at least one blow; then a lit creeper 3 blocks away: alive | 15 s |
| role.rescue | `GUARD_RESCUE=1`, player at health <= 6 hit by a zombie 21 blocks away: zombie dead within 25 s | 20 s |
| role.find_* | `chest`, `village`, `mineshaft`, `portal`, `geode`, `clay`: quiet for 15 s (with a decoy where one makes sense), then the find placed in sight is reported once | 25 s each |
| role.iron | ore outcrop 14 blocks off: iron pickaxe within 6 min | 2 min |
| role.night | goes in, shuts the door, sleeps when the Tester does, gets up | 30 s |
| role.high_ground | Tester on a 12-block pillar: stone pickaxe within 3.5 min | 1.5 min |
| role.chores | empty bag, forest: stone tools + 64 cobblestone within 15 min, never > 56 away, house and chest untouched | 5 min |
| role.soak | the same for a full 15 min into the night with natural mobs: also no death, <= 4 model calls | 15 min |

### Farmer and miner (`--suite farmer`, `--suite miner`, `scenarios/unleashed.ts`)

One instruction, then the Tester stays put. The plains site is levelled to open grass first (72 x 72 for the farmer, 48 x 48 for the miner).

| id | what must hold |
|---|---|
| farmer.plants | tools, all six seeds and a water bucket: >= 5 kinds planted and watered within 7 min |
| farmer.named_spot | "farm right here": all crops within 14 blocks of the player, house 14 blocks away untouched |
| farmer.bad_spot | bare stone at the named spot: says so within 90 s, no farmland anywhere else |
| farmer.harvest | fast growth: harvest stored in its own chest, field replanted; a house with a bed is near, so no house is built; player's chest untouched |
| farmer.house | no home within 35 blocks: house with door, chest, furnace and bed within 17 min |
| farmer.forage | only wheat seeds: melon and pumpkin seeds from the wild, carrots and potatoes from a village and replanted there; a player's garden is left alone |
| farmer.scratch | empty bag, 20 min: a hoe of its own and >= 20 crops standing; house and seed chest of the player untouched |
| miner.no_home | asks for a home, makes a stone pickaxe, 0 mining trips |
| miner.pickaxes | 25 blocks down, then its pickaxes vanish: home within 4 min, bag emptied into the chest; given new ones, back down the same mine |
| miner.food | the same with no food left |
| miner.danger | the same at health 9 with a zombie in the tunnel |
| miner.house | home given by coordinates is a house: mines clear of it, uses the chest inside, breaks nothing |
| miner.scratch | empty bag, 20 min, natural mobs: own tools, >= 25 blocks down, ore found, alive |

### Role perks (`--suite perks`, `scenarios/perks.ts`)

Need the datapack ([ROLE_PERKS.md](ROLE_PERKS.md)). The bot starts with a level from `botMemory`. `npm run perks:check` measures every loot table and the health steps without a model, in about a minute.

| id | what must hold |
|---|---|
| perks.miner_ore | level 10: more raw iron than ore broken, XP for the request, says its level when asked, perk gone with the role |
| perks.level_up | one request away from level 2: server has level 2, one level-up event, mentioned in chat |
| perks.hearts | level 10: max health 24, heals to it, still backs off at 7 health, 24 again after dying |

## Harness additions needed (additive to types.ts)
- `placedBlocks(box)`: count of positions in box that changed air/replaceable → solid since setup ended (Tester `blockUpdate` tracking, like `protect`).
- `foodLevel(player)`, `timeOfDay()` via RCON (`data get entity … foodLevel`, `time query daytime`).
- Suite tags: `Scenario.suite?: "core" | "stretch"` (default core) and runner `--suite`.

**Confirm policy:** `t3.build_house`, `cr.build_house`, `t3.wheat_farm`, `t3.portal` use `ask(…, { confirm: true })`: if the bot proposes a plan and waits (v1's owner-approved propose-and-confirm rule for big/permanent requests), the Tester answers "yes go ahead" (≤2×). Other scenarios never auto-confirm: a trailing question there means the bot gave up.
