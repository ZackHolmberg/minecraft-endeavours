# Structure builds (D24)

**Trigger (live, 2026-11-11):** LordoftheBlock asked Steve for a "way bigger and fancier" white-and-birch mansion. `house` caps at 9x9, so Haiku promised a 21x17 two-storey build "layer by layer" with `placeBlocks`: ~2000 hand-computed coordinates across the 50-turn cap. It never started.

**Owner decisions:** composable parts (not a fixed mansion preset); survival supported too.

## Shape

`build({ blueprint: "structure", params: { design } })`. Haiku maps the request onto parts; `src/build/structure.ts` (pure) compiles them into placements for the existing build job (site, support order + scaffolds, creative just-in-time supply, retries, resume, verification: all unchanged).

- `normalizeDesign(raw, { survival, defaultWall })`: lenient (defaults, clamps reported as `notes` → "Adjusted: … (tell the player)"), idempotent, survival flag fixed into the stored design at start.
- `compileStructure(design)`: masses (body, wings, towers) → union-per-storey walls, slabs with trim edges, corner pillars, windows, doors, stairs, porch, roofs, torches → canonical placements; `structureBlueprint` orients them.
- `structureTooBig`: 4000 blocks creative / 2000 survival, 48 across, 40 tall.

Geometry reference: JOBS.md *Structures*.

## Why survival looks different

The survival builder walks; it never flies or towers. Reach is 4.0 from the eye (~1.6 above the feet). From the top floor that covers 2 rows above the ceiling, so in survival:
- roofs have at most 2 rows (`roofMaxRise` 2), no eaves (an eave corner is diagonal to every standable cell), and gables are built hipped (a gable's upper row runs out over the end walls, 4.01 from the nearest floor cell);
- towers stay at the roof line (size <= 5);
- full-block stairs inside join the storeys (also there in creative, so players can walk the building).

`structure.test.ts` proves it on the compiled mansion: a player-like walk BFS from the front door reaches every storey, and every block is within 4.0 of a reachable cell. It also checks each storey is enclosed (the only way out is the door) and that `planOrder` can support every block on flat ground.

Survival is refused up front when the blocks can't be carried at once (no mid-build restock) or the gap to gather exceeds 256.

## Supporting fixes

- `build` anchors on the ground under a flying requester (the live 9x9 attempt failed with "no ground": the site scan only looks 8 below the anchor).
- Survival stand spots may be one block above the target (the middle of an 11-wide floor is 5 from the ground around it).
- Material check by name: minecraft-data gives slabs/stairs/walls/panes a "block" box, so Haiku's `stone_brick_slab` trim got through (eval run 1). Applies to `house` too.
- Double doors count 2 doors in the material math.
- Structure jobs: 60 min job cap, 40 min per attempt; resume only for the same design (as pixel art).

## Not done (ROADMAP candidates)

- Stairs/slabs as roof material (needs placement with a chosen facing/half: `bot.look` + `_genericPlace` with `forceLook: "ignore"`).
- Interior walls/rooms, furniture, attic access in creative.
- Survival restock from chests mid-build; survival gather of large volumes.

## Verification

- Offline: `structure.test.ts` (normalise, compile, enclosure, support, walkability, survival reach, rotation, caps) and `build.sim.test.ts` *structure* (creative mansion 1500+ blocks all placed with just-in-time batches; survival two-storey house all placed; survival refusal; full-block names). Full suite green apart from the 2 pre-existing `proxy-protocol` panel failures.
- Test server, `cr.structure_manor` ("big two storey stone brick manor ... spruce roof ... porch, about 17 by 13"):
  - run 1: FAIL 0.68: 1430/1432, the door refused: Haiku's trim `stone_brick_slab` made the floor edge under the door a bottom slab (doors need a full block below) → name-based full-block check.
  - run 2: PASS 1.00: Haiku's first call used `stone_brick_stairs` trim, got the refusal, retried with a valid block; 1432/1432 in ~4 min of building (~5.5 blocks/s creative), 4 turns, $0.002.
