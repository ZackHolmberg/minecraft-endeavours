/**
 * Apples out of oak leaves, for when there is nothing to hunt, no berries and nobody handed anything over. One leaf in 200
 * drops one, so this is slow and may well come to nothing: a few trees' lower leaves, for a limited time.
 */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import type { ExcludeFn } from "../jobs/exhausted.js";
import { inventoryTotals } from "../jobs/world-view.js";
import { pickUpNearby } from "../skills/inventory.js";
import { navigate } from "../skills/navigation.js";
import { isFreeableTreeBlock } from "../skills/structure-guard.js";
import { getBotState } from "../state/index.js";

const { goals } = pathfinderPkg;
const RADIUS = 32;
const REACH = 4.3;
const EYE = 1.62;
export const APPLES_MAX_MS = 60_000;
const MAX_WALKS = 8;

/** Oak leaves that belong to a wild tree (a hedge someone planted is `persistent`), nearest first. */
export function wildLeaves(bot: Bot, exclude: ExcludeFn, from: Vec3, maxDist = RADIUS, count = 128): Vec3[] {
  const ids = ["oak_leaves", "dark_oak_leaves"].map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
  const nameAt = (p: Vec3) => bot.blockAt(p, false);
  const verdicts = new Map<string, boolean>();
  return bot
    .findBlocks({ point: from, matching: ids, maxDistance: maxDist, count })
    .filter((p) => String(bot.blockAt(p, false)?.getProperties()["persistent"]) !== "true" && !exclude(p.x, p.y, p.z) && isFreeableTreeBlock(nameAt, p, verdicts));
}

/** Returns the number of apples gained. */
export async function pickApples(bot: Bot, exclude: ExcludeFn, stopped: () => boolean): Promise<number> {
  const count = (): number => inventoryTotals(bot.inventory.slots)["apple"] ?? 0;
  const before = count();
  const until = Date.now() + APPLES_MAX_MS;
  const over = (): boolean => stopped() || Date.now() > until;
  const apple = (): boolean => Object.values(bot.entities).some((e) => e?.name === "item" && e.getDroppedItem?.()?.name === "apple" && e.position.distanceTo(bot.entity.position) <= 8);
  const tried = new Set<string>();
  getBotState(bot.username)?.cancellation.begin();
  for (let walk = 0; walk < MAX_WALKS && !over() && count() === before; walk++) {
    const next = wildLeaves(bot, exclude, bot.entity.position).find((p) => !tried.has(`${p}`));
    if (!next) break;
    // leaves overhead: stand somewhere below or beside them
    const r = await navigate(bot, new goals.GoalNear(next.x, next.y, next.z, 3), { label: "an oak tree, for apples", target: next, timeoutMs: 20_000, escape: "none" });
    if (!r.ok) {
      for (const p of wildLeaves(bot, exclude, next, 4)) tried.add(`${p}`);
      continue;
    }
    // a sword or an axe in hand would only wear out
    if (/_(sword|axe|pickaxe)$/.test(bot.heldItem?.name ?? "")) await bot.unequip("hand").catch(() => {});
    const eye = bot.entity.position.offset(0, EYE, 0);
    for (const p of wildLeaves(bot, exclude, eye, REACH, 64)) {
      if (over() || count() > before) break;
      tried.add(`${p}`);
      const b = bot.blockAt(p);
      if (!b?.name.endsWith("_leaves") || eye.distanceTo(p.offset(0.5, 0.5, 0.5)) > REACH || !bot.canSeeBlock(b)) continue;
      await bot.dig(b, true).catch(() => {});
      if (apple()) await pickUpNearby(bot, { maxDist: 8 });
    }
    tried.add(`${next}`);
    if (!over() && apple()) await pickUpNearby(bot, { maxDist: 8 });
  }
  return count() - before;
}
