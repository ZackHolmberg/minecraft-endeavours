/** Pick ripe sweet berries by hand (right-click: the bush stays and grows back). */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { ExcludeFn } from "../jobs/exhausted.js";
import { inventoryTotals } from "../jobs/world-view.js";
import { navigate } from "../skills/navigation.js";
import { getBotState } from "../state/index.js";

const { goals } = pathfinderPkg;
const RIPE_AGE = 2;
const MAX_BUSHES = 4;

export async function pickBerries(bot: Bot, exclude: ExcludeFn, stopped: () => boolean): Promise<number> {
  const id = bot.registry.blocksByName["sweet_berry_bush"]?.id;
  if (id === undefined) return 0;
  const count = (): number => inventoryTotals(bot.inventory.slots)["sweet_berries"] ?? 0;
  const before = count();
  const bushes = bot
    .findBlocks({ matching: id, maxDistance: 48, count: 32 })
    .filter((p) => !exclude(p.x, p.y, p.z) && Number(bot.blockAt(p)?.getProperties()["age"] ?? 0) >= RIPE_AGE)
    .slice(0, MAX_BUSHES);
  getBotState(bot.username)?.cancellation.begin();
  for (const p of bushes) {
    if (stopped()) break;
    const r = await navigate(bot, new goals.GoalNear(p.x, p.y, p.z, 2), { label: "a berry bush", target: p, timeoutMs: 25_000, escape: "none" });
    const bush = bot.blockAt(p);
    if (!r.ok || !bush || stopped()) continue;
    if (bot.heldItem?.name === "bone_meal") await bot.unequip("hand").catch(() => {});
    await bot.activateBlock(bush).catch(() => {});
    await new Promise((res) => setTimeout(res, 1_200)); // the berries pop out toward the bot
  }
  return count() - before;
}
