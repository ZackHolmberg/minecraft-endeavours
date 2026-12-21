/**
 * `inspect`: a read-only look at a nearby build or at the terrain around, so the model has measured facts to give an
 * opinion ("how does my house look?") or route advice ("which way to the village?") from. The per-task world context
 * only lists a few noteworthy block types with counts; this measures shapes: size, materials, doors, windows, roof,
 * inside space, light, symmetry; and per direction the slope, steps, water, lava, trees and builds.
 *
 * The analysis is pure over a block lookup (`LookAt`) and unit-tested with an in-memory world; the skill reads the
 * live world through `bot.blockAt`. It reports facts only; the model forms the opinion (system prompt
 * "# Looking and opinions").
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { getCurrentConversationPartner } from "../orchestrator/chat-router.js";
import { isCheapBreak, isCraftedBlockName, isLogName, isTreeLog } from "./structure-guard.js";
import type { SkillResult } from "./types.js";

export interface LookBlock {
  name: string;
  /** Block light 0-15 (from torches etc.), when the chunk carries light data. */
  light?: number | undefined;
  skyLight?: number | undefined;
  biome?: string | undefined;
}
/** Block at an integer position; null when that chunk isn't loaded. */
export type LookAt = (p: Vec3) => LookBlock | null;

// ── block classes ────────────────────────────────────────────────────────────

const AIR = new Set(["air", "cave_air", "void_air", "light"]);
const LIQUID_RE = /^(water|lava|bubble_column)$/;
/** Non-solid blocks you walk through: air, plants, decorations, thin layers. */
const OPEN_RE: readonly RegExp[] = [
  /_sapling$/, /_tulip$/, /_mushroom$/, /_roots$/, /_petals$/, /^(sweet_berry_bush|dead_bush)$/, /_carpet$/, /torch$/,
  /^(poppy|dandelion|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|wither_rose)$/,
  /^(sunflower|lilac|rose_bush|peony|pitcher_plant|sugar_cane|kelp|kelp_plant|lily_pad|snow|cobweb|fire|soul_fire)$/,
  /^(wheat|carrots|potatoes|beetroots|melon_stem|pumpkin_stem|attached_melon_stem|attached_pumpkin_stem)$/,
  /_button$/, /^lever$/, /_pressure_plate$/, /(^|_)rail$/, /_sign$/, /_banner$/, /^ladder$/, /^flower_pot$/, /^potted_/,
  /^(redstone_wire|tripwire|tripwire_hook|string)$/, /candle$/, /^end_rod$/, /^chain$/,
];
const LIGHT_RE = /torch$|^lantern$|_lantern$|^glowstone$|^sea_lantern$|^jack_o_lantern$|^redstone_lamp$|campfire$|^shroomlight$|froglight$|^end_rod$|candle$|^beacon$/;
/** Player-placed blocks the structure guard's crafted list doesn't already cover. */
const EXTRA_BUILD_RE: readonly RegExp[] = [
  /cobblestone/, /^stripped_/, LIGHT_RE, /_sign$/, /_banner$/, /^ladder$/, /^chain$/, /^lever$/, /_button$/,
  /_pressure_plate$/, /^flower_pot$/, /^potted_/, /^bell$/, /^farmland$/, /^(wheat|carrots|potatoes|beetroots)$/,
  /^(hay|iron|gold|diamond|emerald|lapis|redstone|coal|copper|netherite|slime|honey|quartz|amethyst)_block$/,
  /^(composter|cauldron|loom|stonecutter|grindstone|smithing_table|cartography_table|fletching_table|jukebox|note_block)$/,
  /^(target|scaffolding|chiseled_bookshelf|decorated_pot|beehive|bee_nest|lodestone|respawn_anchor|crafter)$/,
  /^prismarine/, /^dark_prismarine$/, /^purpur_/, /_concrete_powder$/, /_terracotta$/, /^(exposed_|weathered_|oxidized_|waxed_)/,
];
const DOOR_RE = /_door$/;
const WINDOW_RE = /glass/;
const DETAIL_RE = /_stairs$|_slab$|_trapdoor$|_fence$|_fence_gate$|_wall$/;
const STORAGE_RE = /chest$|^barrel$|shulker_box$/;
const STATION_RE = /^(crafting_table|furnace|blast_furnace|smoker|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|smithing_table|stonecutter|loom|grindstone|cartography_table|fletching_table|lectern|composter|cauldron)$/;
const DECOR_RE = /_carpet$|^flower_pot$|^potted_|_banner$|_sign$|^bookshelf$|^chiseled_bookshelf$|candle$|^decorated_pot$/;
/** Floors mobs can't spawn on (not a full solid top): beds, chests, slabs, stairs, glass, leaves, fences... */
const SPAWN_PROOF_FLOOR_RE = /_bed$|chest$|_slab$|_stairs$|glass|_leaves$|_fence|_wall$|^hopper$|^farmland$|^dirt_path$|_trapdoor$|^(enchanting_table|brewing_stand|cauldron|composter|lectern|stonecutter|grindstone|anvil|chipped_anvil|damaged_anvil)$/;

export const isAirName = (name: string): boolean => AIR.has(name);
export const isLiquidName = (name: string): boolean => LIQUID_RE.test(name);
/** Walk-through: air, plants, torches, carpets, signs... (not liquids, not leaves). */
export function isOpenName(name: string): boolean {
  return AIR.has(name) || (isCheapBreak(name) && !name.endsWith("_leaves")) || OPEN_RE.some((re) => re.test(name));
}
export const isLeaves = (name: string): boolean => name.endsWith("_leaves");
export const isSolidName = (name: string): boolean => !isOpenName(name) && !isLiquidName(name);

/** A block a player placed, by name alone (logs need the tree check: see {@link isBuildAt}). */
export function isBuildName(name: string): boolean {
  if (name.endsWith("_ore")) return false;
  return isCraftedBlockName(name) || EXTRA_BUILD_RE.some((re) => re.test(name));
}

/** Player-placed block at `p`: by name, or a log that isn't part of a natural tree (log cabins, beams). */
function isBuildAt(at: LookAt, p: Vec3, name: string, treeVerdicts: Map<string, boolean>): boolean {
  if (isLogName(name)) return !name.startsWith("stripped_") ? !isTreeLog(at, p, treeVerdicts) : true;
  return isBuildName(name);
}

// ── geometry helpers ─────────────────────────────────────────────────────────

const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;
const HORIZONTAL: readonly [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const N26: readonly Vec3[] = (() => {
  const out: Vec3[] = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    if (dx || dy || dz) out.push(new Vec3(dx, dy, dz));
  }
  return out;
})();

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"] as const;
/** Compass name of a horizontal vector (north = -z, east = +x). */
export function compassOf(dx: number, dz: number): string {
  if (Math.abs(dx) < 0.5 && Math.abs(dz) < 0.5) return "here";
  const deg = (Math.atan2(dx, -dz) * 180) / Math.PI; // 0 = north, 90 = east
  return COMPASS[((Math.round(deg / 45) % 8) + 8) % 8]!;
}

/** Memoise a lookup for one inspection (the flood and the analysis read the same cells many times). */
function memo(at: LookAt): LookAt {
  const cache = new Map<string, LookBlock | null>();
  return (p) => {
    const k = key(p.x, p.y, p.z);
    if (cache.has(k)) return cache.get(k)!;
    const b = at(p);
    cache.set(k, b);
    return b;
  };
}

const pct = (n: number, d: number): number => (d > 0 ? Math.round((100 * n) / d) : 0);
const blockWord = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// ── build inspection ─────────────────────────────────────────────────────────

export interface BuildOptions {
  /** Cube radius searched around the centre for the build's first block (default 12). */
  searchRadius?: number;
  /** Max horizontal distance from the first block the build may extend (default 40). */
  maxSpan?: number;
  /** Max blocks collected (default 6000). */
  maxBlocks?: number;
  /** Where the bot stands, for "N blocks north of you". */
  viewer?: Vec3;
}

export interface BuildReport {
  found: true;
  min: Vec3;
  max: Vec3;
  /** x span, z span, y span. */
  size: { width: number; depth: number; height: number };
  blocks: number;
  truncated: boolean;
  materials: Array<{ name: string; count: number }>;
  doors: number;
  doorSides: string[];
  windows: number;
  windowSides: string[];
  lights: number;
  details: { stairs: number; slabs: number; fences: number; trapdoors: number; walls: number };
  contents: Array<{ name: string; count: number }>;
  roof: { coveredPct: number; shape: "flat" | "sloped" | "none"; rise: number; stairTop: boolean } | null;
  inside: {
    floorTiles: number;
    ceiling: number;
    enclosedPct: number;
    /** Floor tiles at block light 0 (hostile mobs can spawn there); null when light data is missing. */
    darkTiles: number | null;
  } | null;
  symmetry: { axis: "east-west" | "north-south"; pct: number };
  centre: Vec3;
  distance: number | null;
  direction: string | null;
  notes: string[];
}

export type BuildResult = BuildReport | { found: false; reason: string };

/** Find the player build nearest `centre` and measure it. */
export function inspectBuild(rawAt: LookAt, centre: Vec3, opts: BuildOptions = {}): BuildResult {
  const at = memo(rawAt);
  const radius = opts.searchRadius ?? 12;
  const maxSpan = opts.maxSpan ?? 40;
  const maxBlocks = opts.maxBlocks ?? 6000;
  const c = centre.floored();
  const trees = new Map<string, boolean>();

  // Candidate first blocks, nearest first.
  const seeds: Array<{ p: Vec3; d: number }> = [];
  for (let dx = -radius; dx <= radius; dx++) for (let dy = -radius; dy <= radius; dy++) for (let dz = -radius; dz <= radius; dz++) {
    const p = new Vec3(c.x + dx, c.y + dy, c.z + dz);
    const b = at(p);
    if (!b || isAirName(b.name) || isLiquidName(b.name)) continue;
    if (!isBuildAt(at, p, b.name, trees)) continue;
    seeds.push({ p, d: dx * dx + dy * dy * 2 + dz * dz });
  }
  if (seeds.length === 0) return { found: false, reason: `no player-built blocks within ${radius} blocks` };
  seeds.sort((a, b) => a.d - b.d);

  // Flood from the nearest seed; a stray block (a lone torch or table) gives way to the next real build.
  let set = new Map<string, { p: Vec3; name: string }>();
  let truncated = false;
  const tried = new Set<string>();
  for (const seed of seeds.slice(0, 40)) {
    const sk = key(seed.p.x, seed.p.y, seed.p.z);
    if (tried.has(sk)) continue;
    const res = flood(at, seed.p, maxSpan, maxBlocks, trees);
    for (const k of res.set.keys()) tried.add(k);
    if (res.set.size > set.size) {
      set = res.set;
      truncated = res.truncated;
    }
    if (set.size >= 8) break;
  }

  return analyseBuild(at, set, truncated, opts.viewer ?? null);
}

function flood(at: LookAt, seed: Vec3, maxSpan: number, maxBlocks: number, trees: Map<string, boolean>): { set: Map<string, { p: Vec3; name: string }>; truncated: boolean } {
  const set = new Map<string, { p: Vec3; name: string }>();
  const seen = new Set<string>([key(seed.x, seed.y, seed.z)]);
  const queue: Vec3[] = [seed];
  let truncated = false;
  while (queue.length > 0) {
    const p = queue.shift()!;
    const b = at(p);
    if (!b) continue;
    set.set(key(p.x, p.y, p.z), { p, name: b.name });
    if (set.size >= maxBlocks) {
      truncated = true;
      break;
    }
    for (const off of N26) {
      const n = p.plus(off);
      const k = key(n.x, n.y, n.z);
      if (seen.has(k)) continue;
      seen.add(k);
      if (Math.abs(n.x - seed.x) > maxSpan || Math.abs(n.z - seed.z) > maxSpan || Math.abs(n.y - seed.y) > 32) {
        const nb = at(n);
        if (nb && isBuildName(nb.name)) truncated = true;
        continue;
      }
      const nb = at(n);
      if (!nb || isAirName(nb.name) || isLiquidName(nb.name)) continue;
      if (isBuildAt(at, n, nb.name, trees) || setIntoWall(at, n, nb.name)) queue.push(n);
    }
  }
  return { set, truncated };
}

/** A natural solid block (stone, dirt) set into a built wall: two or more placed blocks beside it on its own level. */
function setIntoWall(at: LookAt, p: Vec3, name: string): boolean {
  if (!isSolidName(name) || isLeaves(name) || isLogName(name)) return false;
  let built = 0;
  for (const [dx, dz] of HORIZONTAL) {
    const n = at(new Vec3(p.x + dx, p.y, p.z + dz));
    if (n && isBuildName(n.name)) built += 1;
  }
  return built >= 2;
}

function sideOf(p: Vec3, min: Vec3, max: Vec3): string | null {
  if (p.z === min.z) return "north";
  if (p.z === max.z) return "south";
  if (p.x === max.x) return "east";
  if (p.x === min.x) return "west";
  return null;
}

function analyseBuild(at: LookAt, set: Map<string, { p: Vec3; name: string }>, truncated: boolean, viewer: Vec3 | null): BuildReport {
  const cells = [...set.values()];
  const min = new Vec3(Infinity, Infinity, Infinity);
  const max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const { p } of cells) {
    min.x = Math.min(min.x, p.x); min.y = Math.min(min.y, p.y); min.z = Math.min(min.z, p.z);
    max.x = Math.max(max.x, p.x); max.y = Math.max(max.y, p.y); max.z = Math.max(max.z, p.z);
  }
  const size = { width: max.x - min.x + 1, depth: max.z - min.z + 1, height: max.y - min.y + 1 };

  const counts = new Map<string, number>();
  for (const { name } of cells) counts.set(name, (counts.get(name) ?? 0) + 1);
  const materials = [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

  const doorSides = new Set<string>();
  const windowSides = new Set<string>();
  let doorBlocks = 0;
  let windows = 0;
  let lights = 0;
  const details = { stairs: 0, slabs: 0, fences: 0, trapdoors: 0, walls: 0 };
  const contentCounts = new Map<string, number>();
  for (const { p, name } of cells) {
    if (DOOR_RE.test(name)) {
      doorBlocks += 1;
      const s = sideOf(p, min, max);
      if (s) doorSides.add(s);
    }
    if (WINDOW_RE.test(name)) {
      windows += 1;
      const s = sideOf(p, min, max);
      if (s) windowSides.add(s);
    }
    if (LIGHT_RE.test(name)) lights += 1;
    if (name.endsWith("_stairs")) details.stairs += 1;
    else if (name.endsWith("_slab")) details.slabs += 1;
    else if (name.endsWith("_trapdoor")) details.trapdoors += 1;
    else if (/_fence(_gate)?$/.test(name)) details.fences += 1;
    else if (name.endsWith("_wall")) details.walls += 1;
    if (STORAGE_RE.test(name) || STATION_RE.test(name) || DECOR_RE.test(name) || name.endsWith("_bed")) {
      const label = name.endsWith("_bed") ? "bed" : STORAGE_RE.test(name) ? name.replace(/^(trapped_)/, "") : name;
      contentCounts.set(label, (contentCounts.get(label) ?? 0) + 1);
    }
  }
  if (contentCounts.has("bed")) contentCounts.set("bed", Math.ceil(contentCounts.get("bed")! / 2));
  const contents = [...contentCounts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

  // Roof + inside: only for builds with walls (an inside needs 3x3 and 3 high).
  let roof: BuildReport["roof"] = null;
  let inside: BuildReport["inside"] = null;
  if (size.width >= 3 && size.depth >= 3 && size.height >= 3) {
    const has = (x: number, y: number, z: number): boolean => set.has(key(x, y, z));
    let columns = 0;
    let covered = 0;
    const tops: number[] = [];
    let stairTops = 0;
    let floorTiles = 0;
    let enclosedTiles = 0;
    let darkTiles = 0;
    let lightKnown = false;
    let ceiling = 0;
    for (let x = min.x + 1; x < max.x; x++) for (let z = min.z + 1; z < max.z; z++) {
      columns += 1;
      let top = -Infinity;
      for (let y = max.y; y >= min.y + 2; y--) if (has(x, y, z)) { top = y; break; }
      if (top === -Infinity) continue;
      covered += 1;
      tops.push(top);
      const topName = set.get(key(x, top, z))!.name;
      if (/_stairs$|_slab$/.test(topName)) stairTops += 1;
      // Open cells under the roof standing on something solid = floor tiles.
      let run = 0;
      for (let y = min.y; y < top; y++) {
        const b = at(new Vec3(x, y, z));
        const open = !!b && isOpenName(b.name);
        if (!open) { run = 0; continue; }
        run += 1;
        ceiling = Math.max(ceiling, run);
        const below = at(new Vec3(x, y - 1, z));
        if (run !== 1 || !below || !isSolidName(below.name)) continue;
        floorTiles += 1;
        if (enclosedAt(at, set, x, y, z, min, max)) enclosedTiles += 1;
        if (b!.light !== undefined) {
          lightKnown = true;
          if (b!.light === 0 && !SPAWN_PROOF_FLOOR_RE.test(below.name)) darkTiles += 1;
        }
      }
    }
    const rise = tops.length ? Math.max(...tops) - Math.min(...tops) : 0;
    roof = {
      coveredPct: pct(covered, columns),
      shape: covered === 0 ? "none" : rise === 0 ? "flat" : "sloped",
      rise,
      stairTop: stairTops >= Math.max(1, covered / 3),
    };
    if (floorTiles > 0) inside = { floorTiles, ceiling, enclosedPct: pct(enclosedTiles, floorTiles), darkTiles: lightKnown ? darkTiles : null };
  }

  const symmetry = symmetryOf(set, min, max);
  const centre = new Vec3((min.x + max.x) / 2, min.y, (min.z + max.z) / 2);
  const distance = viewer ? Math.round(Math.hypot(centre.x - viewer.x, centre.z - viewer.z)) : null;
  const direction = viewer ? compassOf(centre.x - viewer.x, centre.z - viewer.z) : null;
  const doors = Math.ceil(doorBlocks / 2);

  const notes: string[] = [];
  if (truncated) notes.push(`only part measured: it is bigger than this look covers`);
  if (size.height <= 2) notes.push("low and flat: no walls or roof (a floor, path, farm or fence)");
  if (roof && inside) {
    if (doors === 0) notes.push("no door");
    if (windows === 0) notes.push("no windows");
    if (roof.coveredPct < 90) notes.push(`roof has gaps: ${100 - roof.coveredPct}% of the inside is open to the sky`);
    if (inside.enclosedPct < 90) notes.push(`walls have openings: ${100 - inside.enclosedPct}% of the floor sees out through a gap`);
    if (lights === 0) notes.push("no light source on it or inside");
    if (inside.darkTiles) notes.push(`${blockWord(inside.darkTiles, "dark floor tile")} inside (light 0): hostile mobs can spawn there at night`);
    if (inside.ceiling <= 1) notes.push("ceiling too low to stand inside");
  } else if (roof && !inside && size.height >= 3) {
    notes.push(roof.coveredPct === 0 ? "no roof and no standing room inside" : "solid or no floor space inside");
  }
  if (materials.length === 1) notes.push(`a single material (${materials[0]!.name})`);
  else if (materials[0] && pct(materials[0].count, cells.length) >= 85) notes.push(`almost all ${materials[0].name} (${pct(materials[0].count, cells.length)}%)`);
  const detailTotal = details.stairs + details.slabs + details.fences + details.trapdoors + details.walls;
  if (cells.length >= 30 && detailTotal === 0) notes.push("no detail blocks (stairs, slabs, fences, trapdoors, walls)");
  if (roof?.shape === "flat" && roof.coveredPct >= 90) notes.push("flat roof");

  return {
    found: true, min, max, size, blocks: cells.length, truncated, materials,
    doors, doorSides: [...doorSides], windows, windowSides: [...windowSides], lights, details, contents,
    roof, inside, symmetry, centre, distance, direction, notes,
  };
}

/** Does a floor tile see a wall (any solid block) within the build's footprint in all four directions? */
function enclosedAt(at: LookAt, set: Map<string, unknown>, x: number, y: number, z: number, min: Vec3, max: Vec3): boolean {
  for (const [dx, dz] of HORIZONTAL) {
    let hit = false;
    for (let cx = x + dx, cz = z + dz; cx >= min.x && cx <= max.x && cz >= min.z && cz <= max.z; cx += dx, cz += dz) {
      if (set.has(key(cx, y, cz))) { hit = true; break; }
      const b = at(new Vec3(cx, y, cz));
      if (b && isSolidName(b.name)) { hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}

function symmetryOf(set: Map<string, { p: Vec3; name: string }>, min: Vec3, max: Vec3): BuildReport["symmetry"] {
  let ew = 0;
  let ns = 0;
  for (const { p, name } of set.values()) {
    if (set.get(key(min.x + max.x - p.x, p.y, p.z))?.name === name) ew += 1;
    if (set.get(key(p.x, p.y, min.z + max.z - p.z))?.name === name) ns += 1;
  }
  return ew >= ns ? { axis: "east-west", pct: pct(ew, set.size) } : { axis: "north-south", pct: pct(ns, set.size) };
}

/** One compact paragraph for the model. */
export function formatBuild(r: BuildResult): string {
  if (!r.found) return `no build found: ${r.reason}.`;
  const where = r.distance !== null && r.direction ? (r.distance <= 2 ? "right here" : `${r.distance} blocks ${r.direction} of you`) : "";
  const top = r.materials.slice(0, 6).map((m) => `${m.name} ${m.count}`).join(", ");
  const more = r.materials.length > 6 ? ` +${r.materials.length - 6} other types` : "";
  const parts: string[] = [
    `build ${where ? `${where}, ` : ""}from ${r.min.x} ${r.min.y} ${r.min.z} to ${r.max.x} ${r.max.y} ${r.max.z}: ${r.size.width} wide (east-west) x ${r.size.depth} deep (north-south) x ${r.size.height} tall, ${r.blocks} blocks`,
    `materials: ${top}${more} (${blockWord(r.materials.length, "type")})`,
    `doors ${r.doors}${r.doorSides.length ? ` (${r.doorSides.join(", ")} side)` : ""}; windows ${blockWord(r.windows, "glass block")}${r.windowSides.length ? ` (${r.windowSides.join(", ")})` : ""}; lights ${r.lights}`,
    `detail: stairs ${r.details.stairs}, slabs ${r.details.slabs}, fences ${r.details.fences}, trapdoors ${r.details.trapdoors}, walls ${r.details.walls}`,
  ];
  if (r.roof) {
    parts.push(r.roof.shape === "none"
      ? "roof: none"
      : `roof: ${r.roof.shape}${r.roof.shape === "sloped" ? ` (rises ${r.roof.rise})` : ""}${r.roof.stairTop ? ", stairs/slabs on top" : ""}, covers ${r.roof.coveredPct}% of the inside`);
  }
  if (r.inside) {
    const dark = r.inside.darkTiles === null ? "light level unknown" : `${r.inside.darkTiles} dark (light 0)`;
    parts.push(`inside: ${r.inside.floorTiles} floor tiles, ceiling ${r.inside.ceiling} high, ${r.inside.enclosedPct}% enclosed, ${dark}`);
  }
  if (r.contents.length) parts.push(`has: ${r.contents.slice(0, 8).map((c) => `${c.name}${c.count > 1 ? ` x${c.count}` : ""}`).join(", ")}`);
  parts.push(`symmetry: ${r.symmetry.pct}% mirrored ${r.symmetry.axis}`);
  if (r.notes.length) parts.push(`notes: ${r.notes.join("; ")}`);
  return `${parts.join(". ")}.`;
}

// ── terrain survey ───────────────────────────────────────────────────────────

export interface RayReport {
  label: string;
  /** Compass direction of the ray. */
  direction: string;
  /** Blocks walked before the ray ended (range, or the edge of the loaded world). */
  reach: number;
  unloadedAt: number | null;
  startY: number;
  endY: number;
  climb: number;
  descent: number;
  /** Steps up of 2+ blocks: a wall to walk around, climb or pillar. */
  steepSteps: number;
  /** Drops of 4+ blocks: fall damage. */
  cliffs: number;
  waterBlocks: number;
  firstWater: number | null;
  lavaBlocks: number;
  firstLava: number | null;
  trees: number;
  firstBuild: number | null;
  /** First step out where the open sky is above you (a cave mouth, the edge of an overhang); null = none in reach. */
  firstSky: number | null;
  /** Solid rock or a cliff face taller than the search window: the walk stops here. */
  wallAt: number | null;
  ground: string[];
  biome: string | null;
  /** Rough walking cost: climbing, steep steps, cliffs, water, lava. Lower is easier. */
  effort: number;
}

export interface TerrainReport {
  from: Vec3;
  biome: string | null;
  rays: RayReport[];
  easiest: string | null;
  target: { direction: string; distance: number; rise: number } | null;
  /** Set when there is no open sky above the starting point: a cave, a tunnel, inside a build. */
  underground: {
    /** Solid blocks overhead within {@link SKY_SCAN}. */
    solidAbove: number;
    /** The ray that reaches open sky soonest, if any. */
    nearestSky: { label: string; direction: string; distance: number } | null;
  } | null;
}

/** How far up the sky check looks for a roof. */
const SKY_SCAN = 64;

/**
 * Is the open sky above the cell at (x, y, z)? True when no solid block sits above it within {@link SKY_SCAN};
 * leaves don't count as a roof. Judged from blocks only: the sky light mineflayer reports is unreliable (live on
 * Paper 1.21.9 it read 0 at the feet and 15 at the head of a bot standing in the open, and 0 at y=300). A loaded
 * cell means its whole chunk column is loaded, so a missing block above it is past the build limit: open sky.
 */
export function skyAbove(at: LookAt, x: number, y: number, z: number): boolean {
  if (!at(new Vec3(x, y, z))) return false;
  for (let cy = y + 1; cy <= y + SKY_SCAN; cy++) {
    const c = at(new Vec3(x, cy, z));
    if (!c) return true;
    if (isSolidName(c.name) && !isLeaves(c.name)) return false;
  }
  return true;
}

function solidAbove(at: LookAt, x: number, y: number, z: number): number {
  let n = 0;
  for (let cy = y + 1; cy <= y + SKY_SCAN; cy++) {
    const c = at(new Vec3(x, cy, z));
    if (!c) break;
    if (isSolidName(c.name) && !isLeaves(c.name)) n += 1;
  }
  return n;
}

export interface TerrainOptions {
  /** Blocks out along each ray (default 48, max 96). */
  range?: number;
  /** Survey toward this point (a straight ray and one 25 degrees either side) instead of the 8 compass directions. */
  toward?: Vec3;
}

interface Surface { y: number; kind: "ground" | "water" | "lava" | "deep" | "wall"; name: string; tree: boolean; build: boolean }

const SURFACE_UP = 12;
const SURFACE_DOWN = 24;

/**
 * Where you'd stand in the column at (x, z): the block with two open cells above it (or a liquid with open air above)
 * closest to the previous step's height `refY`, so a walk stays on the ground under trees and roofs instead of
 * jumping onto canopies. null = chunk not loaded.
 */
function surfaceAt(at: LookAt, x: number, z: number, refY: number): Surface | null {
  const lo = refY - SURFACE_DOWN;
  const hi = refY + SURFACE_UP;
  const names: string[] = [];
  for (let y = lo; y <= hi + 2; y++) {
    const b = at(new Vec3(x, y, z));
    if (!b) return null;
    names.push(b.name);
  }
  const nameAt = (y: number): string => names[y - lo] ?? "air";
  // A tree trunk is something you walk around, not climb: the ground under it counts as the way on.
  const passable = (n: string): boolean => isOpenName(n) || (isLogName(n) && !n.startsWith("stripped_"));
  let best: number | null = null;
  let allSolid = true;
  for (let y = lo; y <= hi; y++) {
    const n = nameAt(y);
    if (isOpenName(n)) { allSolid = false; continue; }
    if (isLogName(n) && !n.startsWith("stripped_")) continue;
    const liquid = isLiquidName(n);
    if (liquid && isLiquidName(nameAt(y + 1))) continue; // below the water's surface
    const standable = passable(nameAt(y + 1)) && (liquid || passable(nameAt(y + 2)));
    if (!standable) continue;
    if (best === null || Math.abs(y - refY) < Math.abs(best - refY) || (Math.abs(y - refY) === Math.abs(best - refY) && y < best)) best = y;
  }
  if (best === null) {
    return allSolid
      ? { y: refY, kind: "wall", name: nameAt(refY + 1), tree: false, build: false } // rock or a cliff taller than the search
      : { y: lo, kind: "deep", name: "air", tree: false, build: false };
  }
  const n = nameAt(best);
  let tree = isLeaves(n);
  let build = isBuildName(n);
  for (let y = best + 1; y <= Math.min(best + 10, hi + 2); y++) {
    const m = nameAt(y);
    if (isLeaves(m) || (isLogName(m) && !m.startsWith("stripped_"))) tree = true;
    if (y <= best + 3 && isBuildName(m)) build = true;
  }
  const kind = n === "lava" ? "lava" : isLiquidName(n) ? "water" : "ground";
  return { y: best, kind, name: n, tree, build };
}

function walkRay(at: LookAt, from: Vec3, angle: number, range: number, label: string): RayReport {
  const dx = Math.sin(angle);
  const dz = -Math.cos(angle);
  const start = from.floored();
  const startSurface = surfaceAt(at, start.x, start.z, start.y - 1);
  let prevY = startSurface?.y ?? start.y - 1;
  const r: RayReport = {
    label, direction: compassOf(dx, dz), reach: 0, unloadedAt: null, startY: prevY, endY: prevY,
    climb: 0, descent: 0, steepSteps: 0, cliffs: 0, waterBlocks: 0, firstWater: null, lavaBlocks: 0, firstLava: null,
    trees: 0, firstBuild: null, firstSky: null, wallAt: null, ground: [], biome: null, effort: 0,
  };
  const ground = new Map<string, number>();
  let lastCol = "";
  let inTree = false;
  for (let s = 1; s <= range; s++) {
    const x = Math.round(start.x + dx * s);
    const z = Math.round(start.z + dz * s);
    const col = `${x},${z}`;
    if (col === lastCol) continue;
    lastCol = col;
    const surf = surfaceAt(at, x, z, prevY);
    if (!surf) { r.unloadedAt = s; break; }
    if (surf.kind === "wall") { r.wallAt = s; break; }
    r.reach = s;
    const dh = surf.y - prevY;
    if (dh > 0) r.climb += dh;
    else r.descent -= dh;
    if (dh >= 2) r.steepSteps += 1;
    if (dh <= -4) r.cliffs += 1;
    if (surf.kind === "water") { r.waterBlocks += 1; r.firstWater ??= s; }
    if (surf.kind === "lava") { r.lavaBlocks += 1; r.firstLava ??= s; }
    if (surf.kind === "deep") r.cliffs += 1;
    if (surf.tree && !inTree) r.trees += 1;
    inTree = surf.tree;
    if (surf.build) r.firstBuild ??= s;
    if (r.firstSky === null && surf.kind !== "deep" && skyAbove(at, x, surf.y + 1, z)) r.firstSky = s;
    if (surf.kind === "ground") ground.set(surf.name, (ground.get(surf.name) ?? 0) + 1);
    if (s === range || s % 8 === 0) r.biome = at(new Vec3(x, surf.y, z))?.biome ?? r.biome;
    prevY = surf.y;
  }
  r.endY = prevY;
  r.ground = [...ground.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([n]) => n);
  r.effort = r.climb + r.descent * 0.5 + r.steepSteps * 4 + r.cliffs * 6 + r.waterBlocks * 2 + r.lavaBlocks * 50 + (r.wallAt !== null ? 40 : 0);
  return r;
}

/** Survey the land around `from` (8 directions) or toward a point (three candidate rays). */
export function surveyTerrain(rawAt: LookAt, from: Vec3, opts: TerrainOptions = {}): TerrainReport {
  const at = memo(rawAt);
  const range = Math.max(8, Math.min(96, Math.round(opts.range ?? 48)));
  const rays: RayReport[] = [];
  let target: TerrainReport["target"] = null;
  if (opts.toward) {
    const tx = opts.toward.x - from.x;
    const tz = opts.toward.z - from.z;
    const distance = Math.round(Math.hypot(tx, tz));
    const angle = Math.atan2(tx, -tz);
    const reach = Math.max(8, Math.min(range, distance || range));
    target = { direction: compassOf(tx, tz), distance, rise: Math.round(opts.toward.y - from.y) };
    const off = (25 * Math.PI) / 180;
    rays.push(walkRay(at, from, angle, reach, "straight"));
    rays.push(walkRay(at, from, angle - off, reach, "bearing left"));
    rays.push(walkRay(at, from, angle + off, reach, "bearing right"));
  } else {
    for (let i = 0; i < 8; i++) rays.push(walkRay(at, from, (i * Math.PI) / 4, range, COMPASS[i]!));
  }
  const usable = rays.filter((r) => r.reach >= Math.min(8, range));
  const easiest = usable.length ? usable.reduce((a, b) => (b.effort / b.reach < a.effort / a.reach ? b : a)).label : null;

  const f = from.floored();
  let underground: TerrainReport["underground"] = null;
  if (!skyAbove(at, f.x, f.y, f.z)) {
    const toSky = rays.filter((r) => r.firstSky !== null).sort((a, b) => a.firstSky! - b.firstSky! || a.effort - b.effort)[0];
    underground = {
      solidAbove: solidAbove(at, f.x, f.y + 1, f.z),
      nearestSky: toSky ? { label: toSky.label, direction: toSky.direction, distance: toSky.firstSky! } : null,
    };
  }
  return { from: f, biome: at(f)?.biome ?? null, rays, easiest, target, underground };
}

function describeRay(r: RayReport): string {
  if (r.reach === 0) return r.wallAt !== null ? `${r.label}: solid rock or a cliff right away` : `${r.label}: not loaded`;
  const net = r.endY - r.startY;
  const shape = r.climb + r.descent <= 4
    ? "flat"
    : r.climb > 4 && r.descent > 4
      ? `hilly (up ${r.climb}, down ${r.descent}, ends ${net >= 0 ? "+" : ""}${net})`
      : net >= 0 ? `rises ${net}` : `drops ${-net}`;
  const bits = [shape];
  if (r.steepSteps) bits.push(blockWord(r.steepSteps, "step 2+ high", "steps 2+ high"));
  if (r.cliffs) bits.push(blockWord(r.cliffs, "drop of 4+", "drops of 4+"));
  if (r.trees) bits.push(r.trees >= 6 ? `forest (~${r.trees} trees)` : blockWord(r.trees, "tree"));
  if (r.ground.length) bits.push(r.ground.join("/"));
  if (r.firstWater !== null) bits.push(`water from ${r.firstWater}m (${blockWord(r.waterBlocks, "block")})`);
  if (r.firstLava !== null) bits.push(`LAVA at ${r.firstLava}m`);
  if (r.firstBuild !== null) bits.push(`a build at ${r.firstBuild}m`);
  if (r.firstSky !== null && r.firstSky > 1) bits.push(`open sky from ${r.firstSky}m`);
  if (r.biome) bits.push(r.biome);
  if (r.wallAt !== null) bits.push(`then solid rock or a cliff taller than 12 at ${r.wallAt}m`);
  if (r.unloadedAt !== null) bits.push(`unloaded past ${r.reach}m`);
  const head = r.label === r.direction ? r.label : `${r.label} (${r.direction})`;
  return `${head}, ${r.reach}m: ${bits.join(", ")}`;
}

export function formatTerrain(t: TerrainReport): string {
  const head = t.target
    ? `toward the target ${t.target.distance} blocks ${t.target.direction} (${t.target.rise >= 0 ? "+" : ""}${t.target.rise} high)`
    : `terrain around ${t.from.x} ${t.from.y} ${t.from.z}${t.biome ? ` (${t.biome})` : ""}`;
  const lines = t.rays.map(describeRay);
  let cave = "";
  if (t.underground) {
    const over = t.underground.solidAbove > 0 ? `, ${blockWord(t.underground.solidAbove, "solid block")} overhead` : "";
    const out = t.underground.nearestSky
      ? `open sky seen ${t.underground.nearestSky.label === t.underground.nearestSky.direction ? t.underground.nearestSky.label : `${t.underground.nearestSky.label} (${t.underground.nearestSky.direction})`} at ${t.underground.nearestSky.distance}m`
      : `no open sky along these straight lines`;
    cave = ` NO OPEN SKY ABOVE (a cave, tunnel or roof${over}); ${out} (for the actual way out: planRoute to the surface).`;
  }
  const tail = t.easiest ? ` Easiest ground: ${t.easiest} (straight-line look, not a route).` : "";
  return `${head}.${cave} ${lines.join(" | ")}.${tail}`;
}

// ── skill ────────────────────────────────────────────────────────────────────

export type PointRef = string | { x: number; y: number; z: number };

export interface InspectParams {
  what: "build" | "terrain";
  /** build: a player (the build they're at) or coords; default the player you're talking to. terrain: where to stand. */
  near?: PointRef;
  /** terrain: a player or coords to compare routes toward. */
  toward?: PointRef;
  /** terrain: blocks out per direction (8-96, default 48). */
  range?: number;
}

export function liveLookAt(bot: Bot): LookAt {
  return (p) => {
    const b = bot.blockAt(p);
    if (!b) return null;
    return { name: b.name, light: b.light, skyLight: b.skyLight, biome: b.biome?.name };
  };
}

function resolvePoint(bot: Bot, ref: PointRef): Vec3 | string {
  if (typeof ref !== "string") return new Vec3(ref.x, ref.y, ref.z);
  const name = ref.trim();
  if (/^(here|me|you|yourself)$/i.test(name) || name.toLowerCase() === bot.username.toLowerCase()) return bot.entity.position.clone();
  const match = Object.keys(bot.players).find((n) => n.toLowerCase() === name.toLowerCase());
  const pos = match ? bot.players[match]?.entity?.position : undefined;
  if (!pos) return `can't see a player called "${name}" nearby; give coordinates instead`;
  return pos.clone();
}

export async function inspect(bot: Bot, params: InspectParams): Promise<SkillResult> {
  const at = liveLookAt(bot);
  const me = bot.entity.position.clone();
  let centre: Vec3 = me;
  if (params.near !== undefined) {
    const p = resolvePoint(bot, params.near);
    if (typeof p === "string") return { ok: false, message: p };
    centre = p;
  } else if (params.what === "build") {
    const partner = getCurrentConversationPartner(bot.username);
    const pos = partner ? bot.players[partner]?.entity?.position : undefined;
    if (pos) centre = pos.clone();
  }

  if (params.what === "build") {
    const report = inspectBuild(at, centre, { viewer: me });
    return { ok: report.found, message: formatBuild(report) };
  }

  let toward: Vec3 | undefined;
  if (params.toward !== undefined) {
    const p = resolvePoint(bot, params.toward);
    if (typeof p === "string") return { ok: false, message: p };
    toward = p;
  }
  const report = surveyTerrain(at, centre, { ...(params.range !== undefined ? { range: params.range } : {}), ...(toward ? { toward } : {}) });
  return { ok: true, message: formatTerrain(report) };
}
