/**
 * Inventory hygiene (pure): what to throw out when the bag fills up. Only surplus the bot collected on its own chores is
 * ever thrown away (`gained`): things a player gave it, or that it fetched for somebody, are not the role's to drop.
 */
export const TIDY_BELOW_FREE = 6;

/** Item → how many to keep. Anything not listed is kept. */
const KEEP: Readonly<Record<string, number>> = {
  cobblestone: 64, dirt: 64, cobbled_deepslate: 0, granite: 0, diorite: 0, andesite: 0, tuff: 0, calcite: 0, gravel: 0, sand: 0, red_sand: 0, flint: 0,
  rotten_flesh: 0, wheat_seeds: 0, stick: 16, spider_eye: 0,
};
const TIERS = ["wooden", "stone", "iron", "diamond", "netherite"];

function keepOf(item: string, inv: Readonly<Record<string, number>>, own: Readonly<Record<string, number>>): number | null {
  if (item in own) return own[item]!;
  if (item in KEEP) return KEEP[item]!;
  if (item.endsWith("_sapling")) return 0;
  const m = /^(wooden|stone)_(pickaxe|axe|sword|shovel|hoe)$/.exec(item);
  if (m && TIERS.slice(TIERS.indexOf(m[1]!) + 1).some((t) => (inv[`${t}_${m[2]}`] ?? 0) > 0)) return 0; // outgrown
  return null;
}

export interface Drop {
  item: string;
  count: number;
}

/** `own`: what this role keeps more (or less) of than the others. */
export function surplus(inv: Readonly<Record<string, number>>, gained: Readonly<Record<string, number>>, freeSlots: number, own: Readonly<Record<string, number>> = {}): Drop[] {
  if (freeSlots >= TIDY_BELOW_FREE) return [];
  const out: Drop[] = [];
  for (const [item, held] of Object.entries(inv)) {
    const keep = keepOf(item, inv, own);
    if (keep === null) continue;
    const count = Math.min(held - keep, gained[item] ?? 0);
    if (count > 0) out.push({ item, count });
  }
  return out;
}

/** Add what a chore brought in; never more than is still there. */
export function updateGained(gained: Record<string, number>, before: Readonly<Record<string, number>> | null, after: Readonly<Record<string, number>>): void {
  if (before) for (const [item, n] of Object.entries(after)) if (n > (before[item] ?? 0)) gained[item] = (gained[item] ?? 0) + n - (before[item] ?? 0);
  for (const item of Object.keys(gained)) {
    gained[item] = Math.min(gained[item]!, after[item] ?? 0);
    if (gained[item] === 0) delete gained[item];
  }
}
