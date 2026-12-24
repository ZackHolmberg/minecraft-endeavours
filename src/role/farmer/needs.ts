/** What the farmer does next (pure): one chore from its needs, the state of its fields and the time of day. */
import type { Goal } from "../../planner/types.js";
import type { ChoreBook } from "../chores.js";
import { recovering } from "../chores.js";
import { cookNeed, FOOD_URGENT, needsFood } from "../needs.js";
import type { Chore, P3, RoleObs } from "../types.js";
import { CROP_INFO, SEEDS, type Plot, type PlotReport } from "./layout.js";
import type { Drop } from "../tidy.js";

const MIN = 60_000;
/** A source that isn't around won't appear in seconds. */
const LONG: readonly [number, number] = [5 * MIN, 30 * MIN];
const SHORT: readonly [number, number] = [30_000, 5 * MIN];

/** A trip to the field is worth it from this many ripe plants, or when the last one is this long ago. */
export const RIPE_BATCH = 6;
export const TEND_EVERY_MS = 2 * MIN;
/** Wheat seeds to go and get when there is nothing to plant. */
const SEEDS_WANTED = 24;
/** Kept in the bag; the rest of the harvest goes into the chest. */
export const KEEP: Readonly<Record<string, number>> = {
  wheat_seeds: 32, beetroot_seeds: 16, carrot: 24, potato: 24, melon_seeds: 9, pumpkin_seeds: 9,
  wheat: 0, beetroot: 0, melon_slice: 8, pumpkin: 0, bread: 16, baked_potato: 16, poisonous_potato: 0,
};
/** Harvest worth a walk to the chest. */
const HAUL_BATCH = 48;
/** A smaller one goes there once the field and the house are seen to. */
const HAUL_IDLE = 12;
const LOW_SLOTS = 8;
const MAX_PLOTS = 3;
const TORCHES = 6;
/** Bread to have on it. */
const BREAD = 6;
/** Further off than this with nothing to do: walk back. */
const AWAY = 32;

export interface FarmerState {
  plots: Plot[];
  /** A player named this spot and there is no field there yet. */
  named: P3 | null;
  /** Why there can't be one at the named spot. */
  blocked: string | null;
  house: { origin: P3; facing: "north" | "south" | "east" | "west"; wall: string; built: boolean; furnished: boolean; bed: boolean } | null;
  chests: P3[];
  lit: boolean;
  fenced: boolean;
  /** Trips made to look for crops: each goes another way. */
  forays: number;
  /** Dirt it put down while building and hasn't taken away yet. */
  scaffolds: Array<P3 & { item: string }>;
}

export const freshFarmer = (): FarmerState => ({ plots: [], named: null, blocked: null, house: null, chests: [], lit: false, fenced: false, forays: 0, scaffolds: [] });

export interface FarmerView {
  now: number;
  obs: RoleObs;
  state: FarmerState;
  night: boolean;
  /** One per plot; null = too far away to see. */
  reports: ReadonlyArray<PlotReport | null>;
  /** A house with a bed (or a remembered home) within reach of the field; null = can't tell from here. */
  home: boolean | null;
  /** Blocks from the bot to its first field. */
  away: number;
  lastTendAt: number;
  haul: Drop[];
  surplus: Drop[];
}

const count = (inv: Readonly<Record<string, number>>, re: RegExp): number => Object.entries(inv).reduce((n, [i, c]) => n + (re.test(i) ? c : 0), 0);
const sum = (o: Readonly<Record<string, number>>): number => Object.values(o).reduce((a, b) => a + b, 0);

/** The harvest beyond what it keeps for planting and eating. */
export function haulOf(inv: Readonly<Record<string, number>>): Drop[] {
  return Object.entries(KEEP).map(([item, keep]) => ({ item, count: (inv[item] ?? 0) - keep })).filter((d) => d.count > 0);
}

/** Planks (or logs) in the bag, for a house that needs some ninety of one kind. */
export const HOUSE = { width: 7, depth: 5, height: 4, windows: 4 } as const;

export function selectFarmerChore(v: FarmerView, book: ChoreBook): Chore | null {
  const { obs: o, state: s, now } = v;
  const inv = o.inventory;
  const has = (item: string): number => inv[item] ?? 0;
  const ready = (c: Chore): boolean => book.ready(c.key, now);
  const list: Chore[] = [];
  const add = (c: Chore): void => void list.push(c);
  const get = (key: string, label: string, goals: Goal[], backoff: readonly [number, number] = LONG): Chore => ({ kind: "gather", key, label, goals, backoff });

  const pickup = o.seedsOnGround ?? o.foodOnGround;
  if (pickup) add({ kind: "pickup", key: "pickup", label: "picking something up", at: pickup });
  if (v.night) add({ kind: "night", key: "night", label: "turning in for the night", backoff: [MIN, 3 * MIN] });
  const hurt = recovering(o);
  if (hurt) return list.find(ready) ?? null;

  const hungry = needsFood(o.food, o.foodHeld) && o.freeSlots > 0;
  const food: Chore = { kind: "food", key: "food", label: "looking for something to eat", backoff: [2 * MIN, 10 * MIN] };
  if (hungry && o.food <= FOOD_URGENT) add(food);
  if (v.surplus.length > 0) add({ kind: "tidy", key: "tidy", label: "throwing out some junk", drops: v.surplus });

  // tools first: without a hoe there is no field, without an axe no house
  const tool = (kind: string): boolean => count(inv, new RegExp(`^(stone|iron|diamond|netherite)_${kind}$`)) > 0;
  const lacks = ["axe", "pickaxe", "hoe", "sword"].filter((k) => !tool(k));
  if (lacks.length > 0) add(get("tools", `making stone tools (${lacks.join(", ")})`, lacks.map((k) => ({ item: `stone_${k}`, count: 1 })), SHORT));
  if (count(inv, /_hoe$/) === 0) add(get("hoe", "making a hoe", [{ item: "wooden_hoe", count: 1 }], SHORT));

  // the field
  if (s.named && !s.blocked) add({ kind: "survey", key: "survey", label: "laying out a field where I was told", at: s.named, backoff: SHORT });
  if (s.plots.length === 0) {
    if (!s.named) add({ kind: "survey", key: "survey", label: "looking for good land to farm", backoff: SHORT });
    return finish(list);
  }
  const seen = v.reports.filter((r): r is PlotReport => r !== null);
  if (seen.length < v.reports.length) add({ kind: "home", key: "home", label: "going back to my farm" });
  const todo = (op: keyof PlotReport["todo"]): number => seen.reduce((n, r) => n + r.todo[op], 0);
  const work = seen.reduce((n, r) => n + sum(r.todo), 0);
  const ripe = todo("harvest") + todo("fruit");
  const upkeep = work - ripe;
  if (seen.some((r) => r.dry) && has("water_bucket") === 0 && has("bucket") > 0) add({ kind: "tend", key: "fill", label: "fetching water for my field", backoff: LONG });
  // put the harvest away before bringing in more
  const haul = v.haul.reduce((n, d) => n + d.count, 0);
  const store: Chore = { kind: "store", key: "store", label: "putting the harvest away", backoff: [2 * MIN, 15 * MIN] };
  if (haul >= HAUL_BATCH || (haul > 0 && o.freeSlots < LOW_SLOTS)) add(store);
  if (upkeep > 0 || ripe >= RIPE_BATCH || (ripe > 0 && now - v.lastTendAt > TEND_EVERY_MS)) {
    add({ kind: "tend", key: "tend", label: ripe > 0 ? "harvesting and replanting" : "working my field", backoff: [20_000, 3 * MIN] });
  }
  const bare = seen.some((r) => r.planted < r.cells * 0.35);
  if (bare && has("wheat_seeds") < 4) add(get("seeds", "gathering wheat seeds", [{ item: "wheat_seeds", count: SEEDS_WANTED }], SHORT));
  if (seen.some((r) => r.holes > 0) && has("dirt") === 0) add(get("dirt", "digging up some dirt", [{ item: "dirt", count: 12 }]));

  if (hungry) add(food);
  const cook = cookNeed(inv);
  if (cook) add({ kind: "cook", ...cook, backoff: SHORT });
  if (has("bread") < BREAD && has("wheat") >= 3) add(get("bread", "baking bread", [{ item: "bread", count: has("bread") + Math.min(BREAD, Math.floor(has("wheat") / 3)) }], SHORT));

  // a roof over its head, when there is no home around
  const h = s.house;
  if (h && !h.built) add({ kind: "house", key: "house", label: "building myself a house", backoff: SHORT });
  else if (!h && v.home === false) add({ kind: "house", key: "house", label: "starting on a house by the field", backoff: SHORT });
  else if (h && !h.furnished) add({ kind: "furnish", key: "furnish", label: "furnishing the house", backoff: LONG });
  else if (h && !h.bed) add({ kind: "furnish", key: "bed", label: "getting myself a bed", backoff: LONG });

  if (seen.some((r) => r.dry) && has("water_bucket") + has("bucket") === 0) add(get("bucket", "making a bucket, for water", [{ item: "bucket", count: 1 }], [10 * MIN, 60 * MIN]));
  if (!s.lit) {
    if (has("torch") < TORCHES) add(get("torches", "making torches", [{ item: "torch", count: TORCHES }]));
    else add({ kind: "furnish", key: "light", label: "putting torches round my field", backoff: LONG });
  }
  if (haul >= HAUL_IDLE) add(store); // before setting out on something new
  const missing = [...new Set(seen.flatMap((r) => r.missing))];
  if (missing.length > 0 && !v.night) add({ kind: "forage", key: "forage", label: `looking for ${missing.map((c) => CROP_INFO[c].seed.replaceAll("_", " ")).join(", ")}`, backoff: [10 * MIN, 40 * MIN], restMs: 10 * MIN });
  const settled = s.lit && (h ? h.built && h.furnished : v.home !== false);
  if (settled && !s.fenced) add({ kind: "fence", key: "fence", label: "fencing in my field", backoff: LONG });
  // one field at a time: another only once the last is well planted
  if (settled && s.fenced && s.plots.length < MAX_PLOTS && seen.length === s.plots.length && seen.every((r) => r.planted >= r.cells * 0.8 && r.growing.length >= 3)) {
    add({ kind: "survey", key: "survey-next", label: "laying out another field", backoff: [15 * MIN, 60 * MIN] });
  }
  if (v.away > AWAY) add({ kind: "home", key: "home", label: "going back to my farm" });
  add({ kind: "wander", key: "wander", label: "looking over my farm", backoff: SHORT, restMs: 40_000 });
  return finish(list);

  function finish(all: Chore[]): Chore | null {
    // after dark it stays at the field and in the house, whatever is on the list
    const out = v.night ? all.filter((c) => ["pickup", "night", "tidy", "tend", "store", "home"].includes(c.kind) || c.key === "bread") : all;
    return out.find(ready) ?? null;
  }
}

/** Seeds a player could help with, once it has looked for itself. */
export function askFor(v: FarmerView, book: ChoreBook): string[] {
  if (v.obs.online.length === 0 || book.ready("forage", v.now)) return [];
  const all = v.reports.flatMap((r) => r?.missing ?? []);
  return [...new Set(all)].map((c) => CROP_INFO[c].seed);
}

export const isSeed = (item: string): boolean => SEEDS.includes(item);
