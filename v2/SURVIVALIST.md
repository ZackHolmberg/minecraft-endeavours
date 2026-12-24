# Survivalist role

**Status:** all six slices and the optional rescue rule are built and were tested live on the test server, one bot and one test player (branch `v2-roles`, formerly `v2-survivalist`). The farmer and miner under *Later roles* are built too: [FARMER_MINER.md](FARMER_MINER.md). What it does today: [../JOBS.md](../JOBS.md) *Role chores*. The rest of this file is the design; the code differs from it in these points:

- **No drops picked up while wandering**, only food after it asked for some: a dropped item may be somebody's.
- **Shield:** made after the iron sword, carried in the off hand (unless something else is in it). It is up between the bot's own blows, and against a creeper about to go off that the bot couldn't get clear of. Not used while running from something that shoots.
- **Apples** are the very last resort, after asking for food: up to a minute per try, wild oak and dark oak leaves only (no `persistent` ones, nothing near crafted blocks). One leaf in 200 drops an apple, so most tries find none.
- **Rescue** is switched on with `GUARD_RESCUE=1` in `.env`. It only applies while the bot itself is above 8 health.
- **Never takes from chests** and never smelts near a furnace that isn't its own.
- **The noticer only reports what the bot or a player could see** (line of sight), so it is no x-ray.
- **A chest is a find** when no bed, door, crafting table, furnace, torch, lantern or campfire is within 10 blocks, the bot didn't see a player put it down, and it isn't within 24 blocks of a remembered base. One that belongs to a structure is reported as that structure.
- **A village** needs a villager in sight plus enough of: bell, second villager, different workstations.
- **Building** means 8 building blocks put down within 6 blocks of the players in 90 s. Clay and sand are mentioned only then, never otherwise.
- **Digging depth** counts from the group or from the ground below them, whichever allows more (players on a roof or a hill).
- **At night** it goes in when all players in reach are in a building; with someone still outside it stays with them.
- `attack` by kind ("cow") now passes over named, leashed, boated and baby animals for requested attacks too; naming the pet still works.

- **Shooters** (skeletons, pillagers, witches ...) count as a threat within 12 blocks instead of 8: they fire from outside the smaller radius.
- **Badly hurt** (below 12) it rests near the group while it heals; at 8 or less it retreats, and runs when standing next to a player doesn't stop the hits.
- **Out of view of the group** (it died, or they left) it walks in legs to where it last saw them, up to 9 minutes, then searches there.
- **After asking for food** it waits 20 s for an answer, and drops a chore to pick up food it asked for.

- **Creepers** keep to the player they picked, whoever hits them. The bot hits one until it hisses, and gets clear only if it is the bot the creeper is after.
- **Drowned with tridents** throw for about 8 damage: it runs to dry ground out of their range, and swims after no drowned. Strolls at night stay within 10 blocks of the group and 10 blocks from water.
- **A mob it gave up on** is left alone for 20 s, unless it hurts somebody again.

Nights without armor are still the riskiest part: rerun `role.soak` and `role.night_out` after changing the guard.

Levels, extra drops and extra hearts: [ROLE_PERKS.md](ROLE_PERKS.md).

28 repeatable scenarios: `npm run eval -- --suite role ...`, listed in [SCENARIOS.md](SCENARIOS.md) *Survivalist role*.

Not covered: several bots at once, a dungeon found underground, and naturally generated structures (the finds are tested with a few of their blocks placed by hand). A player who teleports far away isn't found: it only knows where it last saw them.

Design note for a standing **role**: a third bot mode next to "idle" and "doing a job". In this mode the bot plays survival alongside the players on its own initiative. It stays near the group, wanders, gathers building blocks, slowly works up the tool ladder, keeps itself fed (and asks for food when it can't), defends the group from mobs the way a dog would, and points out interesting finds. Later roles (`farmer`, `miner`) reuse the same machinery.

Context: [../ARCHITECTURE.md](../ARCHITECTURE.md) (push work down the stack), [../JOBS.md](../JOBS.md) (runner, planner, recovery ladder), [DECISIONS.md](DECISIONS.md) (D10 jobs, Haiku-only).

## Core decision

**A role is a standing controller above the job runner, not an LLM loop.** It keeps picking small, bounded *chores* and runs them as ordinary jobs through the existing `JobRunner`. Haiku is woken only for a few rate-limited events. Everything that runs on a tick (leash, guard, chore choice, scanning for finds) is TypeScript.

```
Player request (achieve/build/follow)  ── pre-empts ──┐
                                                      ▼
RoleController (survivalist)  ── picks the next chore ─►  JobRunner (one active job, as today)
  ├─ GroupAnchor   (pure): largest cluster of humans, centroid, leash
  ├─ Guard         (bot-bound): dog-like defence, owns movement while it fights
  ├─ ChoreSelector (pure): priority/utility over needs → a small job
  └─ Noticer       (pure + scan): findings → rate-limited "[noticed]" events for Haiku
```

Reused as-is: runner, planner, recovery ladder, `FollowTracker`, the defend reflex and `melee-guard.ts`, the 5 s utility-block scan, world.json POIs, the job-event path into Haiku.

## Components

### 1. Role scaffolding
- Tool `setRole({ role: "survivalist" | "none" })`. Exempt from job auto-cancel.
- Persisted in `role.json` in the bot's memory dir. Context block line: `# Role: survivalist — gathering cobblestone`.
- A player's job, or any non-exempt Haiku tool call, **pauses** the role. It resumes when that job/task ends.
- **Chore jobs do not queue `[job finished]` / `[job failed]` events.** Otherwise they would use up the 3-per-10-min `JobEventLimiter` cap and wake Haiku for every chore. Only the role events below reach Haiku.
- Telemetry: `role_chore` (start/end/kind/outcome), `role_event`.

### 2. Group anchor and leash (`role/group.ts`, pure)
- Cluster the online human players (exclude bots from `config/bots.yml`): single-linkage, ~24 blocks. Take the largest cluster; on a tie, prefer the conversation partner.
- Server facts (`data/spigot.yml`, `server.properties`): player tracking 128, monsters 96, view and simulation distance 10 chunks. Mobs tick only within simulation distance of a player.
- **Soft radius ~32** (where chores happen) and **hard radius ~56** (drop the chore and return). This keeps the bot well inside the players' tracking range and in ticking chunks.
- A leash watchdog cancels the running chore when the group moves away. Players who drop out of sight are handled by the `FollowTracker` search legs.

### 3. Guard (dog-like defence)

Every trigger is gated on the **bot's own distance to the mob first**. The bot never runs back across the leash to help.

| Check | Rule |
|---|---|
| **Engage radius** (from the bot) | Mob within **~16 blocks of the bot** (20 for one that is hurting the bot itself). Outside that nothing triggers, `entityHurt` included. |
| **Who it protects** | Inside that radius: a hostile within ~8 blocks of a group member or of the bot, or one that just hurt a player (`entityHurt` with a source). The one that hurt a player wins over one that's only nearby. |
| **Chase cap** | Stop after ~12 blocks from the protected player, or after ~10 s, then go back to the chore. |
| **Retreat** | Health ≤ 8: move toward the players, or to ground away from every mob around when that doesn't help. |

Notes:
- mineflayer fires `entityHurt` for any tracked player (up to 128 blocks here), so the engage radius is mandatory, not an optimisation.
- **Never targets:** players, tamed wolves or cats, villagers, iron golems, or neutral mobs that aren't angry (endermen, zombified piglins).
- Creepers: see the status section above. Wardens: flee.
- Guard is the **top-priority phase of the role loop**, not a free-running reflex, so it doesn't fight a chore's pathfinder for control. Outside the role the existing reach-only defend reflex is unchanged.
- The radii are constants in the guard module, tuned after live play.
- Optional, off by default: a "rescue" exception that widens the engage radius to ~24 only when the player being hit is at ≤ 6 health.

### 4. Chore selector (pure)

Priority over needs. Every chore is a small job limited to the leash, ~2-4 min.

| Priority | Chore | Notes |
|---|---|---|
| 1 | Return to group | outside the hard radius |
| 2 | Food | below ~12 hunger, or no food held |
| 3 | Tool ladder | wooden → stone pick/axe/sword → furnace → iron pick/sword → shield → iron armor; the rung comes from the inventory |
| 4 | Block stockpile | soft targets e.g. 64 cobblestone, 32 dirt, 16 logs; aware of free inventory space |
| 5 | Wander | random natural spot inside the soft radius, look around, pick up drops; not while a player is talking to it |

**Planner/runner change: a `bounded` option for role chores.** It caps the scan radius to the leash and turns off widen, explore and relocate, which can carry the bot up to 250 blocks away. Iron gets mined only when it's visible inside the leash, or when the group itself is underground. A **no-dig zone** around remembered base POIs stops it pockmarking someone's yard. The natural-terrain allowlist and structure guard apply as usual.

### 5. Food

The biggest gap: the planner doesn't model mob drops (ROADMAP, *Planner coverage*).
- New `hunt` step: attack a passive mob, pick up the drops. Planner entries such as cow → beef, then cook with the existing `smelt` step. Sweet berries and apples from leaves as extra sources.
- **Hunting rules:** never named, leashed, baby or fenced-in animals (reuse the structure guard to recognise pens). Leave at least 2 of each kind in an area so they can breed.
- **Asking for food:** at food ≤ 8, with no food held and no source inside the leash, queue `[role] hungry: food 6/20, no food, no animals within 32`. Haiku turns it into one line ("anyone got spare bread? starving over here"). At most once per 10 min. Items tossed to it are picked up.

### 6. Noticer (findings)
- Deterministic scan over loaded chunks. The client can't see structure names, so it uses block-signature heuristics:
  - spawner + mossy cobblestone → dungeon
  - bell + workstations + villagers → village
  - rails + cobweb underground → mineshaft
  - crying obsidian → ruined portal
  - also: amethyst (geode), prismarine (monument), chests out in the wild, exposed diamond / emerald / ancient debris, lava next to a player, a witch or pillager patrol
- **Relevance score:** rarity × closeness to the group × the group's current activity (mining → ores count for more; building → sand or clay nearby counts for more).
- Duplicates are dropped using world.json POIs (type + region). Each find is stored as a POI.
- Above a threshold: `[noticed] 3 diamond_ore ~12 blocks NE, below you (y=-58)`. Haiku decides whether and how to mention it, and may stay silent. At most 1 per 5 min, never mid-fight.

### 7. Generalising to other roles

```ts
interface Role {
  name: string;
  selectChore(view: RoleView, state: RoleState): Chore | null;
  noticerWeights: Partial<Record<FindingKind, number>>;
  leash: LeashPolicy;
  guard: GuardPolicy | null;
}
```

Shared: RoleController, chore → job adapter, group anchor/leash, guard, noticer.
- **Farmer:** harvest and replant near a farm POI, deposit into a chest.
- **Miner:** branch-mine from a `mine_entrance` POI, deposit ores.

## Haiku touchpoints

All event-driven and rate-limited: role on/off, `[role] hungry`, `[noticed] …`, lost the group ("where'd you guys go?"), an occasional milestone ("got an iron pickaxe"), plus normal chat. Expected load: ~6-12 short Haiku tasks per hour, on the cached prefix.

## Slices

Each is judged with eval scenarios, `--repeat`.

1. **Scaffolding, anchor, leash, wander.** Tester walks 80 blocks → bot stays within 40. No chore events reach Haiku.
2. **Guard.** RCON zombie near the Tester → dead within N s; 0 hits on players, villagers, wolves; creeper doesn't damage the Tester. Zombie hitting the Tester 30 blocks from the bot → bot does **not** come back.
3. **Bounded chores** (tool ladder + stockpile). 15 idle minutes → stone tools + 64 cobblestone, never beyond 56 blocks.
4. **Food** (hunt, planner mob drops, cooking, asking). Low hunger via RCON, once with cows near and once with none.
5. **Noticer.** A placed spawner or diamond ore → exactly one mention, no repeat.
6. **Polish.** Sleep when the players sleep, stay inside with the group at night instead of a solo `surviveNight`, inventory hygiene.

## Risks and open questions
- **One job slot:** chores are replaced constantly. Fine if chores stay short and the role pauses cleanly while a Haiku task is in flight.
- **Movement ownership:** guard vs chore pathfinding. Guard runs as a phase of the role loop (§3).
- **Budget:** total Haiku calls on the shared Pro 5-hour window (D8). Measure `role_event` volume in live play.
- Multiple bots in one role: double-targeting the same mob, shared stockpiles. Deferred.

## Model assessment: Haiku vs Sonnet

**Haiku 5.5 is enough for this design.** Its work here is the same judgment-only work it already does at 95% on the eval: switch the role on, phrase a finding, ask for food, chat, react to a failed chore. Each is a short, single decision from a structured event.

Haiku would fail if the LLM *were* the survival loop, re-reading `observeSurroundings` every few seconds and choosing actions. That's the v1 shape (45%). Sonnet would do that better but it's still the wrong architecture:
- every decision takes seconds
- Sonnet 5.5 is $2 / $10 per MTok against Haiku 5.5 from $0.10 / $0.50; on the Pro plan that means burning the shared window much faster
- it still couldn't fight in real time; guard and movement must be TypeScript whatever the model

The one place a stronger model might pay off is **noticer relevance** (knowing a finding matters *in context*). Plan:
1. Build slice 5 on Haiku. The noticer pre-ranks candidates and includes a one-line summary of what the group is doing.
2. If scenarios show trivia or missed context, add a per-event model override (the backend already takes `modelHint` per session).
3. A/B Sonnet on `[noticed]` events only.

This keeps the standing Haiku-only decision unless measurement says otherwise.
