/**
 * minecraft-data keeps one material per block. Blocks that need better than a wooden pickaxe (iron, copper, gold,
 * diamond, lapis, redstone and emerald ore, obsidian, metal blocks...) carry the tag `incorrect_for_wooden_tool`
 * there instead of `mineable/pickaxe`, so prismarine-block finds a speed for wooden tools only: an iron pickaxe digs
 * iron ore at hand speed, 4.55 s instead of 0.75 s, and mineflayer waits that long before it reports the block dug.
 * In the game every one of these blocks is `mineable/pickaxe` and nothing else (checked against the 1.21.9 block tags).
 * What a tool can harvest is separate data (`harvestTools`) and stays as it is.
 */
import type { Bot } from "mineflayer";

const PICKAXE = "mineable/pickaxe";

interface DigData {
  blocksArray: Array<{ material?: string | null }>;
  materials: Record<string, unknown>;
}

/** Gives the mislabelled blocks their pickaxe material back; returns how many there were. */
export function fixPickaxeMaterials(data: DigData): number {
  if (!data.materials[PICKAXE]) return 0;
  const wrong = data.blocksArray.filter((b) => /^incorrect_for_\w+_tool$/.test(b.material ?? ""));
  for (const b of wrong) b.material = PICKAXE;
  return wrong.length;
}

/** The registry comes with the connection, before any chunk; a block copies its material when it is read. */
export function fixOreDigTime(bot: Bot): void {
  const set = (): void => {
    const registry = (bot as unknown as { registry?: DigData }).registry;
    if (registry) fixPickaxeMaterials(registry);
  };
  set();
  bot.once("inject_allowed", set);
}
