/**
 * WorldView builder: the planner's picture of the world, from the live bot +
 * world memory. Cheap by design: one bounded pass (block-scan.ts) for the
 * block types the goal's plan could use (logs, stone, ores, sand, …).
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { readWorldKnowledge } from "../memory/world-knowledge.js";
import { plan as planGoals } from "../planner/plan.js";
import type { Goal, WorldView } from "../planner/types.js";
import { currentGameMode } from "../skills/game-mode.js";
import { huntableCounts } from "../skills/hunting.js";
import { scanNearestBlocks } from "./block-scan.js";
import { touchesLiquid, type ExcludeFn } from "./exhausted.js";
import { isTreeLogName, speciesViewScore } from "../skills/tree-felling.js";

export const DEFAULT_SCAN_RADIUS = 48;
const STATION_RADIUS = 32;
const STATIONS: ReadonlySet<string> = new Set(["crafting_table", "furnace"]);
/** The client only sees entities this far out anyway (server tracking range for animals is 48-96). */
const HUNT_RADIUS = 48;
/** Nearest positions kept per block type (we only need count>0 and the nearest distance). */
const PER_TYPE_COUNT = 8;
const MAX_CONTAINER_DISTANCE = 200;
/** Every type is scanned at the base radius; wider ones only look for the goal's own gather blocks the base scan missed. */
const BASE_SCAN_RADIUS = 48;
const WIDE_SCAN_RADII = [96, 160] as const;
const WIDE_PER_TYPE_COUNT = 2;
/** Logs are scanned wider: a tall tree's canopy would fill the nearest-N and hide a short tree behind it. */
const LOG_PER_TYPE_COUNT = 64;
/** A species with logs in view but none fellable from the ground stays a last resort (not "absent"). */
const UNFELLABLE_SPECIES_PENALTY = 60;

/** Always-scanned resource families (matched against registry block names). */
const BASE_RESOURCE = [
  /_log$/, // all tree species (stripped_* excluded below)
  /^(stone|deepslate|cobblestone|cobbled_deepslate|andesite|diorite|granite|tuff)$/,
  /_ore$/,
  /^(sand|red_sand|gravel|clay|sugar_cane|pumpkin|melon|bamboo|obsidian|wheat)$/,
];

/** Names (from `names`) the scan should look for, given the planner's gather blocks for these goals. */
export function relevantBlockNames(names: readonly string[], goalBlocks: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const n of names) {
    if (n.startsWith("stripped_")) continue;
    if (BASE_RESOURCE.some((re) => re.test(n))) out.add(n);
  }
  for (const b of goalBlocks) if (names.includes(b)) out.add(b);
  return [...out];
}

/** Blocks the planner would gather for `goals` with nothing in view (so we scan for all of them). */
export function goalGatherBlocks(goals: Goal[], inventory: Record<string, number>, position: { x: number; y: number; z: number }): string[] {
  const empty: WorldView = {
    inventory,
    gameMode: "survival",
    nearbyBlocks: {},
    stations: { crafting_table: false, furnace: false },
    containers: [],
    position,
    dimension: "overworld",
  };
  const p = planGoals(goals, empty);
  const out = new Set<string>();
  for (const s of p.steps) if (s.op === "gather") for (const b of s.blocks) out.add(b);
  return [...out];
}

/** Item → count over main inventory, hotbar, armor and offhand (not the crafting grid). */
export function inventoryTotals(slots: ReadonlyArray<{ name: string; count: number } | null | undefined>): Record<string, number> {
  const inv: Record<string, number> = {};
  slots.forEach((it, i) => {
    if (!it) return;
    if (i >= 1 && i <= 4) return; // 2x2 crafting grid (slot 0 = craft output)
    if (i === 0) return;
    inv[it.name] = (inv[it.name] ?? 0) + it.count;
  });
  return inv;
}

function dimensionOf(bot: Bot): WorldView["dimension"] {
  const d = String(bot.game?.dimension ?? "overworld");
  if (d.includes("nether")) return "the_nether";
  if (d.includes("end")) return "the_end";
  return "overworld";
}

export async function buildWorldView(bot: Bot, goals: Goal[], radius: number = DEFAULT_SCAN_RADIUS, exclude?: ExcludeFn, stop?: () => boolean): Promise<WorldView> {
  const mode = currentGameMode(bot);
  const pos = bot.entity.position.clone(); // stable across the yields below
  const position = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
  const inventory = inventoryTotals(bot.inventory.slots);

  const nearbyBlocks: WorldView["nearbyBlocks"] = {};
  const registryNames = Object.keys(bot.registry.blocksByName);
  const goalBlocks = goalGatherBlocks(goals, inventory, position);
  const wanted = relevantBlockNames(registryNames, goalBlocks);
  const blockName = (x: number, y: number, z: number): string | null => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
  // an exhausted area (unreachable ores, see exhausted.ts) is not "in view"; same rule as the gather: after an area was
  // written off, ore touching water / lava is not a source either
  const accept = exclude
    ? (name: string, x: number, y: number, z: number): boolean => STATIONS.has(name) || (!exclude(x, y, z) && !(name.endsWith("_ore") && touchesLiquid(blockName, x, y, z)))
    : undefined;
  const scan = async (names: readonly string[], maxDistance: number, count: number, extra: readonly string[] = []): Promise<Map<string, Vec3[]>> => {
    const want = new Map<string, number>(extra.map((n) => [n, 1]));
    for (const n of names) want.set(n, isTreeLogName(n) ? Math.max(count, LOG_PER_TYPE_COUNT) : count);
    const all = await scanNearestBlocks(bot, { point: pos, maxDistance, want, accept, stop });
    for (const name of names) {
      const found = all.get(name);
      if (!found) continue;
      const nearest = found[0]!.distanceTo(pos);
      if (isTreeLogName(name)) {
        // Felling-aware: `nearest` becomes distance + tree penalty of the best tree choppable from the ground
        // (short trees first), so the planner prefers a small oak over a jungle giant. See skills/tree-felling.ts.
        const v = speciesViewScore((p) => bot.blockAt(p), found, pos);
        nearbyBlocks[name] = v
          ? { count: v.count, nearest: Math.round(v.score * 10) / 10 }
          : { count: found.length, nearest: Math.round((nearest + UNFELLABLE_SPECIES_PENALTY) * 10) / 10 };
      } else nearbyBlocks[name] = { count: found.length, nearest: Math.round(nearest * 10) / 10 };
    }
    return all;
  };
  const base = await scan(wanted, Math.min(radius, BASE_SCAN_RADIUS), PER_TYPE_COUNT, [...STATIONS]);
  // wide radii: only what the goal itself needs and the base scan did not find
  for (const r of WIDE_SCAN_RADII) {
    const missing = goalBlocks.filter((b) => registryNames.includes(b) && !nearbyBlocks[b]);
    if (r <= radius && missing.length > 0) await scan(missing, r, WIDE_PER_TYPE_COUNT);
  }

  const near = (block: string): boolean => (base.get(block)?.[0]?.distanceTo(pos) ?? Infinity) <= STATION_RADIUS;
  const stations = { crafting_table: near("crafting_table"), furnace: near("furnace") };

  const containers: WorldView["containers"] = [];
  try {
    const world = await readWorldKnowledge(bot.username);
    for (const c of world.containers) {
      if (!c.contents || c.contents.length === 0) continue;
      if (new Vec3(c.position.x, c.position.y, c.position.z).distanceTo(pos) > MAX_CONTAINER_DISTANCE) continue;
      const items: Record<string, number> = {};
      for (const it of c.contents) items[it.item] = (items[it.item] ?? 0) + it.count;
      containers.push({ pos: { x: c.position.x, y: c.position.y, z: c.position.z }, items });
    }
  } catch {
    // world memory is optional
  }

  return {
    inventory,
    gameMode: mode === "creative" ? "creative" : "survival",
    nearbyBlocks,
    nearbyMobs: huntableCounts(bot, HUNT_RADIUS, exclude),
    stations,
    containers,
    position,
    dimension: dimensionOf(bot),
  };
}
