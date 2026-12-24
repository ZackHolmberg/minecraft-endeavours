/**
 * Mob drops the planner can hunt for: farm animals only. minecraft-data's loot table lists every drop as "1", so the
 * mobs are named here; the hunt step counts what actually lands in the bag. Hostile mobs' drops (string, gunpowder,
 * bones) stay unplannable: they can't be found on demand.
 */
export const HUNT_DROPS: Readonly<Record<string, readonly string[]>> = {
  beef: ["cow", "mooshroom"],
  leather: ["cow", "mooshroom"],
  porkchop: ["pig"],
  mutton: ["sheep"],
  white_wool: ["sheep"], // most sheep; the step counts what lands in the bag, so another colour just doesn't count
  chicken: ["chicken"],
  feather: ["chicken"],
  rabbit: ["rabbit"],
};

export const HUNTED_MOBS: readonly string[] = [...new Set(Object.values(HUNT_DROPS).flat())];
