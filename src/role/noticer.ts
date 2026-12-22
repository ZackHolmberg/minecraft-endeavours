/**
 * Findings worth mentioning (pure): turns interesting blocks and mobs in plain sight into at most one short line now and
 * then. Only what the bot or a player could actually see counts (the caller checks the line of sight): a friend who
 * announces ore through solid rock is not a friend but an x-ray.
 */
import { compassOf } from "../skills/look.js";
import { dist3 } from "./group.js";
import type { P3, SeenPlayer } from "./types.js";

export type FindingKind =
  | "diamond" | "ancient_debris" | "emerald"
  | "dungeon" | "mineshaft" | "village" | "ruined_portal" | "geode" | "monument" | "archaeology"
  | "patrol" | "witch" | "trader" | "lava"
  | "chest" | "clay" | "sand";

export interface Finding {
  kind: FindingKind;
  /** What to call it: "3 diamond_ore", "a dungeon (mob spawner)". */
  what: string;
  pos: P3;
}

/** Rarity / usefulness, 0..10. */
const WEIGHT: Readonly<Record<FindingKind, number>> = {
  diamond: 10, ancient_debris: 10, monument: 9, dungeon: 8, patrol: 8, village: 7, mineshaft: 7, ruined_portal: 6, emerald: 6, geode: 6, witch: 6, lava: 6, archaeology: 5, trader: 4.5, chest: 5.5, clay: 5.5, sand: 4.5,
};
/** What builders are short of; nobody else needs to hear about a beach. */
const MATERIALS: ReadonlySet<FindingKind> = new Set(["clay", "sand"]);
const MATERIAL_MIN = 6;
/** Exciting while mining, less so while everyone is up on the surface. */
const ORES: ReadonlySet<FindingKind> = new Set(["diamond", "ancient_debris", "emerald"]);
/** Another one of these this close is the same find (a structure is big, a vein is small). */
const SAME_WITHIN: Readonly<Partial<Record<FindingKind, number>>> = { diamond: 16, ancient_debris: 16, emerald: 24, lava: 24 };
const SAME_DEFAULT = 80;
export const THRESHOLD = 4;
export const NOTICE_GAP_MS = 5 * 60_000;
/** Mobs move on; a new patrol later is news again. */
export const FORGET_MOBS_MS = 30 * 60_000;
const MOBS: ReadonlySet<FindingKind> = new Set(["patrol", "witch", "trader"]);

const ORE_KIND: Readonly<Record<string, FindingKind>> = {
  diamond_ore: "diamond", deepslate_diamond_ore: "diamond", emerald_ore: "emerald", deepslate_emerald_ore: "emerald", ancient_debris: "ancient_debris",
};
/** Where villagers work. */
export const WORKSTATIONS: readonly string[] = ["composter", "lectern", "smoker", "blast_furnace", "cartography_table", "fletching_table", "grindstone", "loom", "stonecutter", "brewing_stand", "smithing_table"];
/** Somebody lives here: a chest among these is theirs. */
const LIVED_IN = /_bed$|^(crafting_table|furnace|torch|wall_torch|lantern|campfire)$|_door$/;
export const isLivedIn = (name: string): boolean => LIVED_IN.test(name);
/** Scanned for only while the group builds: there is a lot of it about. */
export const MATERIAL_BLOCKS: readonly string[] = ["clay", "sand"];
/** Blocks the scan looks for. */
export const SIGNATURE_BLOCKS: readonly string[] = [
  ...Object.keys(ORE_KIND), "spawner", "mossy_cobblestone", "cobweb", "rail", "crying_obsidian", "budding_amethyst", "amethyst_cluster", "prismarine", "bell", "suspicious_sand", "suspicious_gravel", "chest", ...WORKSTATIONS,
];

export interface SeenBlock {
  name: string;
  pos: P3;
}
export interface SeenMob {
  name: string;
  pos: P3;
}

const near = (list: readonly SeenBlock[], names: readonly string[], pos: P3, r: number): number => list.filter((b) => names.includes(b.name) && dist3(b.pos, pos) <= r).length;

const STRUCTURES: ReadonlySet<FindingKind> = new Set(["dungeon", "mineshaft", "village", "ruined_portal", "geode", "monument", "archaeology"]);

/** A bell counts double, then one each for (up to two) villagers and for every kind of workstation. Nothing without a villager. */
function villageScore(blocks: readonly SeenBlock[], mobs: readonly SeenMob[], pos: P3): number {
  const villagers = mobs.filter((m) => m.name === "villager" && dist3(m.pos, pos) <= 48).length;
  if (villagers === 0) return 0;
  const names = new Set(blocks.filter((b) => dist3(b.pos, pos) <= 48).map((b) => b.name));
  return (names.has("bell") ? 2 : 0) + Math.min(2, villagers) + WORKSTATIONS.filter((w) => names.has(w)).length;
}

/** Group visible signature blocks and mobs into findings. `lavaBy` = players with lava right next to them. */
export function findingsFrom(blocks: readonly SeenBlock[], mobs: readonly SeenMob[], lavaBy: ReadonlyArray<{ player: string; pos: P3 }> = []): Finding[] {
  const out: Finding[] = [];
  const add = (f: Finding): void => {
    if (!out.some((o) => o.kind === f.kind && dist3(o.pos, f.pos) <= (SAME_WITHIN[f.kind] ?? SAME_DEFAULT))) out.push(f);
  };
  for (const b of blocks) {
    const ore = ORE_KIND[b.name];
    if (ore) {
      const n = blocks.filter((o) => ORE_KIND[o.name] === ore && dist3(o.pos, b.pos) <= 8).length;
      add({ kind: ore, what: `${n} ${b.name}`, pos: b.pos });
    } else if (b.name === "spawner") {
      if (near(blocks, ["cobweb", "rail"], b.pos, 8) >= 3) add({ kind: "mineshaft", what: "an abandoned mineshaft (cave spider spawner, cobwebs)", pos: b.pos });
      else add({ kind: "dungeon", what: "a dungeon (mob spawner, there may be chests)", pos: b.pos });
    } else if (b.name === "cobweb" && near(blocks, ["cobweb"], b.pos, 12) >= 3 && near(blocks, ["rail"], b.pos, 16) >= 1) add({ kind: "mineshaft", what: "an abandoned mineshaft", pos: b.pos });
    else if (b.name === "crying_obsidian") add({ kind: "ruined_portal", what: "a ruined portal (usually has a chest)", pos: b.pos });
    else if (b.name === "budding_amethyst" || (b.name === "amethyst_cluster" && near(blocks, ["amethyst_cluster"], b.pos, 8) >= 3)) add({ kind: "geode", what: "an amethyst geode", pos: b.pos });
    else if (b.name === "prismarine" && near(blocks, ["prismarine"], b.pos, 12) >= 6) add({ kind: "monument", what: "an ocean monument", pos: b.pos });
    else if ((b.name === "bell" || WORKSTATIONS.includes(b.name)) && villageScore(blocks, mobs, b.pos) >= 4) add({ kind: "village", what: "a village", pos: b.pos });
    else if (MATERIAL_BLOCKS.includes(b.name) && near(blocks, [b.name], b.pos, 8) >= MATERIAL_MIN) add({ kind: b.name as FindingKind, what: b.name === "clay" ? "a patch of clay" : "plenty of sand", pos: b.pos });
    else if (b.name.startsWith("suspicious_")) add({ kind: "archaeology", what: `${b.name} (brushable)`, pos: b.pos });
  }
  const pillagers = mobs.filter((m) => m.name === "pillager");
  if (pillagers.length >= 2) add({ kind: "patrol", what: `a pillager patrol (${pillagers.length} of them)`, pos: pillagers[0]!.pos });
  for (const m of mobs) {
    if (m.name === "witch") add({ kind: "witch", what: "a witch", pos: m.pos });
    else if (m.name === "wandering_trader") add({ kind: "trader", what: "a wandering trader", pos: m.pos });
  }
  // after the structures: the chest that belongs to one of them is no find of its own
  for (const b of blocks) if (b.name === "chest" && !out.some((o) => STRUCTURES.has(o.kind) && dist3(o.pos, b.pos) <= 32)) add({ kind: "chest", what: "a chest out in the open, with nobody living around it", pos: b.pos });
  for (const l of lavaBy) add({ kind: "lava", what: `lava right next to ${l.player}`, pos: l.pos });
  return out;
}

/** 0..~13: rarity x closeness to the group x what the group is doing. */
export function score(f: Finding, members: readonly SeenPlayer[], underground: boolean, building = false): number {
  if (MATERIALS.has(f.kind) && !building) return 0;
  const d = members.reduce((m, p) => Math.min(m, dist3(p.pos, f.pos)), Infinity);
  if (!Number.isFinite(d)) return 0;
  const close = d <= 8 ? 1 : Math.max(0.4, 1 - (d - 8) / 66);
  const fit = ORES.has(f.kind) ? (underground ? 1.3 : 1) : 1;
  return WEIGHT[f.kind] * close * fit;
}

export interface Known {
  kind: string;
  pos: P3;
  at: number;
}

export const isKnown = (f: Finding, known: readonly Known[], now: number): boolean =>
  known.some((k) => k.kind === f.kind && dist3(k.pos, f.pos) <= (SAME_WITHIN[f.kind] ?? SAME_DEFAULT) && !(MOBS.has(f.kind) && now - k.at > FORGET_MOBS_MS));

/** The best new finding above the threshold, or null. */
export function pickFinding(found: readonly Finding[], known: readonly Known[], members: readonly SeenPlayer[], underground: boolean, now: number, building = false): Finding | null {
  let best: { f: Finding; s: number } | null = null;
  for (const f of found) {
    if (isKnown(f, known, now)) continue;
    const s = score(f, members, underground, building);
    if (s >= THRESHOLD && (!best || s > best.s)) best = { f, s };
  }
  return best?.f ?? null;
}

export function describeFinding(f: Finding, members: readonly SeenPlayer[]): string {
  const p = members.reduce((a, b) => (dist3(b.pos, f.pos) < dist3(a.pos, f.pos) ? b : a));
  const dx = f.pos.x - p.pos.x;
  const dz = f.pos.z - p.pos.z;
  const dy = Math.round(f.pos.y - p.pos.y);
  const flat = Math.round(Math.hypot(dx, dz));
  const where = f.kind === "lava" ? "" : ` ${flat <= 2 ? "right by" : `~${flat} blocks ${compassOf(dx, dz)} of`} ${p.name}${Math.abs(dy) >= 3 ? `, ${Math.abs(dy)} ${dy < 0 ? "below" : "above"}` : ""}`;
  return `[noticed] ${f.what}${where} (${Math.floor(f.pos.x)}, ${Math.floor(f.pos.y)}, ${Math.floor(f.pos.z)})`;
}
