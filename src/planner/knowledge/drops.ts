/**
 * Block drops minecraft-data gets wrong or leaves out: drops that only come with a chance.
 *
 * minecraft-data lists no drops at all for `short_grass`, `tall_grass` and `large_fern`, and lists `fern` as always
 * dropping wheat seeds. In vanilla all four drop wheat seeds 1 time in 8 (12.5%) when broken without shears. Without
 * this table the planner could only get seeds from ferns (rare), so a farm build from scratch had no real seed source.
 */
export interface ChanceDrop {
  item: string;
  /** Chance per block broken (no Fortune). */
  chance: number;
}

export const CHANCE_DROPS: Readonly<Record<string, readonly ChanceDrop[]>> = {
  short_grass: [{ item: "wheat_seeds", chance: 0.125 }],
  tall_grass: [{ item: "wheat_seeds", chance: 0.125 }],
  fern: [{ item: "wheat_seeds", chance: 0.125 }],
  large_fern: [{ item: "wheat_seeds", chance: 0.125 }],
};

/** Blocks with a chance drop of `item`, most common first (table order). */
export function chanceSourcesOf(item: string): string[] {
  return Object.entries(CHANCE_DROPS)
    .filter(([, drops]) => drops.some((d) => d.item === item))
    .map(([block]) => block);
}

/** True when `block` is listed here: a break that drops nothing is normal for it, not a sign of trouble. */
export function isChanceDropBlock(block: string): boolean {
  return block in CHANCE_DROPS;
}
