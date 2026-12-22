/** What a survivalist is short of (pure): the next rung of the tool ladder, then a small stockpile. */
import type { Goal } from "../planner/types.js";

export interface ItemNeed {
  /** Back-off key: a source that isn't here blocks everything that needs it, not the rest. */
  key: string;
  label: string;
  goals: Goal[];
}

const TIERS = ["wooden", "golden", "stone", "iron", "diamond", "netherite"];
const tierOf = (item: string): number => TIERS.findIndex((t) => item.startsWith(`${t}_`));

/** Best tier held of e.g. "pickaxe", -1 for none. */
function best(inv: Readonly<Record<string, number>>, kind: string): number {
  let t = -1;
  for (const [item, n] of Object.entries(inv)) if (n > 0 && item.endsWith(`_${kind}`)) t = Math.max(t, tierOf(item));
  return t;
}
const STONE = TIERS.indexOf("stone");
const IRON = TIERS.indexOf("iron");

export const STOCK: ReadonlyArray<{ goal: string; count: number; label: string; counts: (item: string) => boolean }> = [
  { goal: "cobblestone", count: 64, label: "gathering cobblestone", counts: (i) => i === "cobblestone" },
  { goal: "#log", count: 16, label: "chopping some wood", counts: (i) => /_(log|stem)$/.test(i) && !i.startsWith("stripped_") },
  { goal: "dirt", count: 32, label: "gathering dirt", counts: (i) => i === "dirt" },
];
/** Refill once a stock has dropped below this share, so a few used blocks don't start a trip. */
export const REFILL_BELOW = 0.75;
/** Free slots to keep: a full bag can't pick up what someone tosses it. */
export const MIN_FREE_SLOTS = 4;

export const stockOf = (inv: Readonly<Record<string, number>>, s: (typeof STOCK)[number]): number =>
  Object.entries(inv).reduce((n, [item, c]) => n + (s.counts(item) ? c : 0), 0);

const ARMOR: ReadonlyArray<readonly [string, string]> = [["chestplate", "an iron chestplate"], ["leggings", "iron leggings"], ["helmet", "an iron helmet"], ["boots", "iron boots"]];

/** At or below this hunger, food comes before everything else. */
export const FOOD_URGENT = 12;
/** At or below this, with nothing to eat and nothing to hunt, the bot asks the players. */
export const FOOD_ASK = 8;
/** Raw meat and what it becomes in a furnace. */
export const COOKED: Readonly<Record<string, string>> = { beef: "cooked_beef", porkchop: "cooked_porkchop", mutton: "cooked_mutton", chicken: "cooked_chicken", rabbit: "cooked_rabbit" };
const MIN_TO_COOK = 2;

export const needsFood = (food: number, foodHeld: number): boolean => foodHeld === 0 || (food <= FOOD_URGENT && foodHeld < 2);

/** Cook what raw meat it carries; the goal counts what is already cooked. */
export function cookNeed(inv: Readonly<Record<string, number>>): ItemNeed | null {
  const goals = Object.entries(COOKED).filter(([raw]) => (inv[raw] ?? 0) >= MIN_TO_COOK).map(([raw, cooked]) => ({ item: cooked, count: (inv[cooked] ?? 0) + inv[raw]! }));
  return goals.length > 0 ? { key: "cook", label: "cooking some meat", goals } : null;
}

/** Everything wanted, most useful first. `inv` includes worn armor. */
export function itemNeeds(inv: Readonly<Record<string, number>>, freeSlots: number): ItemNeed[] {
  const out: ItemNeed[] = [];
  if (freeSlots < 2) return out;
  const stone = ["pickaxe", "sword", "axe"].filter((k) => best(inv, k) < STONE);
  if (stone.length > 0) out.push({ key: "stone-tools", label: stone.length === 3 ? "making stone tools" : `making a stone ${stone.join(" and ")}`, goals: stone.map((k) => ({ item: `stone_${k}`, count: 1 })) });
  if (best(inv, "pickaxe") >= STONE) {
    // one iron rung at a time, one shared key: they all wait for the same ore
    const iron: Array<readonly [string, string]> = [];
    if (best(inv, "pickaxe") < IRON) iron.push(["iron_pickaxe", "an iron pickaxe"]);
    if (best(inv, "sword") < IRON) iron.push(["iron_sword", "an iron sword"]);
    if (!inv["shield"]) iron.push(["shield", "a shield"]);
    for (const [part, label] of ARMOR) if (best(inv, part) < IRON) iron.push([`iron_${part}`, label]);
    const next = iron[0];
    if (next) out.push({ key: "iron", label: `making ${next[1]}`, goals: [{ item: next[0], count: 1 }] });
  }
  if (freeSlots >= MIN_FREE_SLOTS) {
    // wood and dirt come off by hand; where there is no stone about, they are still worth having
    for (const s of STOCK) if ((s.goal !== "cobblestone" || best(inv, "pickaxe") >= 0) && stockOf(inv, s) < s.count * REFILL_BELOW) out.push({ key: `stock:${s.goal}`, label: s.label, goals: [{ item: s.goal, count: s.count }] });
  }
  return out;
}
