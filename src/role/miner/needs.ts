/** When the miner has to come up, and what it does next (pure). */
import type { Goal } from "../../planner/types.js";
import type { ChoreBook } from "../chores.js";
import { recovering } from "../chores.js";
import { cookNeed, FOOD_URGENT } from "../needs.js";
import type { Drop } from "../tidy.js";
import type { Chore, P3, RoleObs } from "../types.js";
import type { Mine } from "./branch.js";

const MIN = 60_000;
const LONG: readonly [number, number] = [5 * MIN, 30 * MIN];
const SHORT: readonly [number, number] = [30_000, 5 * MIN];

/** Below this many blocks left in all its pickaxes together, it can't be sure to dig its way anywhere. */
export const PICK_USES_LOW = 40;
export const HEALTH_LOW = 10;
export const FOOD_LOW = 8;
/** Without anything to eat on it, it turns back earlier. */
export const FOOD_LOW_EMPTY = 14;
export const SLOTS_LOW = 2;
/** Fit to go down again. */
const HEALTH_OK = 16;
const FOOD_KIT = 6;
const TORCH_KIT = 16;
const PICKS_KIT = 2;
const LOGS_KIT = 8;
/** One stretch of digging; everything is looked at again after it. */
export const STRETCH_MS = 5 * MIN;

/** Stays in the bag when it empties it at home. Everything the mine yields beyond this goes in the chest. */
const KEEP: Readonly<Record<string, number>> = { coal: 16, charcoal: 16, cobblestone: 32, cobbled_deepslate: 16, torch: 64, stick: 8, dirt: 16, crafting_table: 1, furnace: 1, bucket: 1, water_bucket: 1 };
const GEAR = /_(pickaxe|sword|axe|shovel|helmet|chestplate|leggings|boots|bed)$|^shield$|^bow$|^arrow$/;
/** Raw iron still needed for its own pickaxe. */
const IRON_KIT = 3;

export interface MinerState {
  home: P3 | null;
  chests: P3[];
  mine: Mine | null;
  /** Entrances it gave up on. */
  spent: P3[];
  /** Why the trip is over; cleared once it has been home. */
  over: string | null;
  /** It has told the players about its first diamonds. */
  diamonds: boolean;
}
export const freshMiner = (): MinerState => ({ home: null, chests: [], mine: null, spent: [], over: null, diamonds: false });

export interface MinerView {
  now: number;
  obs: RoleObs;
  state: MinerState;
  night: boolean;
  /** Several blocks of rock overhead. */
  below: boolean;
  /** Blocks left in all pickaxes together. */
  pickUses: number;
  /** Something hurt it in the last few seconds. */
  attacked: boolean;
  isFood: (item: string) => boolean;
  atHome: boolean;
  surplus: Drop[];
}

const count = (inv: Readonly<Record<string, number>>, re: RegExp): number => Object.entries(inv).reduce((n, [i, c]) => n + (re.test(i) ? c : 0), 0);

/** Can it make itself another stone pickaxe on the spot? */
export function canMakePick(inv: Readonly<Record<string, number>>): boolean {
  const stone = (inv["cobblestone"] ?? 0) + (inv["cobbled_deepslate"] ?? 0) + (inv["blackstone"] ?? 0);
  const planks = count(inv, /_planks$/) + 4 * count(inv, /_(log|stem)$/);
  const forSticks = (inv["stick"] ?? 0) >= 2 ? 0 : 2;
  return stone >= 3 && planks >= forSticks + (inv["crafting_table"] ? 0 : 4);
}

/** The requirement that isn't met any more, or null: any one of these ends the trip. */
export function tripOver(v: Pick<MinerView, "obs" | "pickUses" | "attacked"> & { makingPick?: boolean }): string | null {
  const { obs: o } = v;
  if (o.health <= HEALTH_LOW) return "I'm badly hurt";
  if (v.attacked && o.health < 12) return "I'm under attack";
  if (o.food <= FOOD_LOW && o.foodHeld === 0) return "I'm starving and out of food";
  if (o.food <= FOOD_LOW_EMPTY && o.foodHeld === 0) return "I'm out of food";
  // halfway through crafting one the wood is gone and the pickaxe isn't there yet
  if (!v.makingPick && v.pickUses < PICK_USES_LOW && !canMakePick(o.inventory)) return v.pickUses === 0 ? "I'm out of pickaxes" : "my last pickaxe is nearly worn out";
  if (o.freeSlots <= SLOTS_LOW) return "my bag is full";
  return null;
}

export function haulOf(inv: Readonly<Record<string, number>>, isFood: (i: string) => boolean): Drop[] {
  const ironPick = count(inv, /^(iron|diamond|netherite)_pickaxe$/) > 0;
  const out: Drop[] = [];
  let logs = LOGS_KIT;
  for (const [item, n] of Object.entries(inv)) {
    if (GEAR.test(item) || isFood(item)) continue;
    let keep = KEEP[item] ?? 0;
    if (/_(log|planks)$/.test(item)) {
      keep = Math.min(n, logs);
      logs -= keep;
    }
    if (!ironPick && (item === "raw_iron" || item === "iron_ingot")) keep = IRON_KIT;
    if (n > keep) out.push({ item, count: n - keep });
  }
  return out;
}

/** What it still wants on it before it goes down, most important first. */
/** With this much in its stomach it can start a trip with no food on it: getting hungry sends it home. */
export const FOOD_FRESH = 18;

export function kitNeeds(v: Pick<MinerView, "obs" | "pickUses">): Array<{ key: string; label: string; goals: Goal[]; must: boolean }> {
  const { inventory: inv, foodHeld } = v.obs;
  const out: Array<{ key: string; label: string; goals: Goal[]; must: boolean }> = [];
  const picks = count(inv, /^(stone|iron|diamond|netherite)_pickaxe$/);
  const iron = (inv["raw_iron"] ?? 0) + (inv["iron_ingot"] ?? 0);
  if (count(inv, /^(iron|diamond|netherite)_pickaxe$/) === 0 && iron >= IRON_KIT) out.push({ key: "iron-pick", label: "making an iron pickaxe", goals: [{ item: "iron_pickaxe", count: 1 }], must: false });
  // a worn one doesn't count for much
  if (picks < PICKS_KIT || v.pickUses < PICK_USES_LOW * 2) out.push({ key: "picks", label: "making pickaxes", goals: [{ item: "stone_pickaxe", count: (inv["stone_pickaxe"] ?? 0) + Math.max(1, PICKS_KIT - picks) }], must: true });
  if (count(inv, /^(stone|iron|diamond|netherite)_sword$/) === 0) out.push({ key: "sword", label: "making a sword", goals: [{ item: "stone_sword", count: 1 }], must: false });
  // without one it would wear out its sword on the trees
  if (count(inv, /^(stone|iron|diamond|netherite)_axe$/) === 0) out.push({ key: "axe", label: "making an axe", goals: [{ item: "stone_axe", count: 1 }], must: false });
  if (count(inv, /_(log|stem)$/) * 4 + count(inv, /_planks$/) < LOGS_KIT * 2) out.push({ key: "logs", label: "chopping some wood for the mine", goals: [{ item: "#log", count: LOGS_KIT }], must: false });
  if ((inv["torch"] ?? 0) < TORCH_KIT / 2) out.push({ key: "torches", label: "making torches", goals: [{ item: "torch", count: TORCH_KIT }], must: false });
  if (foodHeld < FOOD_KIT) out.push({ key: "food", label: "looking for something to eat", goals: [], must: foodHeld === 0 && v.obs.food < FOOD_FRESH });
  return out;
}

export function selectMinerChore(v: MinerView, book: ChoreBook): Chore | null {
  const { obs: o, state: s, now } = v;
  const ready = (k: string): boolean => book.ready(k, now);
  const list: Chore[] = [];
  const add = (c: Chore): void => void list.push(c);
  const first = (): Chore | null => list.find((c) => ready(c.key)) ?? null;
  const kit = (): Chore[] =>
    kitNeeds(v).map((n) => (n.key === "food" ? { kind: "food" as const, key: "food", label: n.label, backoff: [2 * MIN, 10 * MIN] as const } : { kind: "gather" as const, key: n.key, label: n.label, goals: n.goals, backoff: LONG }));

  // on the way home nothing else matters
  const why = s.over ?? tripOver(v);
  if (s.home && why && !v.atHome) {
    add({ kind: "home", key: "home", label: `going home: ${why}`, backoff: [10_000, 2 * MIN] });
    return first();
  }
  if (o.foodOnGround && o.foodHeld < FOOD_KIT) add({ kind: "pickup", key: "pickup", label: "picking up some food", at: o.foodOnGround });
  if (v.night && !v.below) add({ kind: "night", key: "night", label: "turning in for the night", backoff: [MIN, 3 * MIN] });
  if (!s.home) {
    // gear up while it waits to be told where home is
    if (recovering(o) || v.night) return first();
    for (const c of kit()) add(c);
    return first();
  }
  if (v.atHome) {
    const haul = haulOf(o.inventory, v.isFood);
    if (haul.length > 0 && (s.over !== null || haul.reduce((n, d) => n + d.count, 0) >= 16)) add({ kind: "store", key: "store", label: "emptying my bag at home", backoff: [MIN, 15 * MIN] });
  }
  if (o.food <= FOOD_URGENT && o.foodHeld === 0) add({ kind: "food", key: "food", label: "looking for something to eat", backoff: [2 * MIN, 10 * MIN] });
  if (v.night && !v.below) return first(); // no trips overland in the dark
  if (o.health < HEALTH_OK && v.atHome) return first(); // rest until fit
  const cook = cookNeed(o.inventory);
  if (cook && !v.below) add({ kind: "cook", ...cook, backoff: SHORT });
  if (v.below) {
    // a new pickaxe can be made down there
    if (v.pickUses < PICK_USES_LOW && canMakePick(o.inventory)) {
      add({ kind: "gather", key: "pick-below", label: "making another pickaxe", goals: [{ item: "stone_pickaxe", count: (o.inventory["stone_pickaxe"] ?? 0) + 1 }], backoff: SHORT });
    }
    if (count(o.inventory, /^(iron|diamond|netherite)_pickaxe$/) === 0 && (o.inventory["raw_iron"] ?? 0) + (o.inventory["iron_ingot"] ?? 0) >= IRON_KIT && canMakePick(o.inventory)) {
      add({ kind: "gather", key: "iron-pick", label: "making an iron pickaxe", goals: [{ item: "iron_pickaxe", count: 1 }], backoff: LONG });
    }
    if ((o.inventory["torch"] ?? 0) === 0 && (o.inventory["coal"] ?? 0) >= 4 && count(o.inventory, /_(log|planks)$/) > 0) {
      add({ kind: "gather", key: "torches", label: "making torches", goals: [{ item: "torch", count: TORCH_KIT }], backoff: LONG });
    }
    if (v.surplus.length > 0) add({ kind: "tidy", key: "tidy", label: "throwing out some rock", drops: v.surplus, backoff: SHORT });
  } else for (const c of kit()) add(c);
  if (!why && (v.below || !kitNeeds(v).some((n) => n.must))) add({ kind: "mine", key: "mine", label: s.mine ? "mining" : "starting a mine", backoff: [20_000, 10 * MIN] });
  return first();
}
