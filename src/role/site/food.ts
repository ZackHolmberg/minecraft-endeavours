/** Something to eat for a role that may wander: what is in view, else on a walk in some new direction (`hops` 0: no walk, and no picking through leaves either). */
import type { Bot } from "mineflayer";
import type { ChoreRunContext } from "../../jobs/runner.js";
import type { StepResult } from "../../jobs/types.js";
import type { ItemWorker, RoamOptions } from "../item-work.js";
import { stoppedFn, walkLegs } from "./travel.js";

const HOP = 40;
const HOPS = 4;
/** Less than this left: no more walking. */
const MIN_LEFT_MS = 90_000;

export async function findFood(bot: Bot, items: Pick<ItemWorker, "roamFeed">, roam: RoamOptions, ctx: ChoreRunContext, hops = HOPS, walk = walkLegs): Promise<StepResult> {
  const stopped = stoppedFn(bot, ctx);
  let r = await items.roamFeed(ctx, hops > 0 ? roam : { ...roam, apples: false });
  let way = Math.random() * 2 * Math.PI;
  for (let i = 0; i < hops && !r.ok && !stopped() && ctx.deadline - Date.now() > MIN_LEFT_MS; i++) {
    const at = bot.entity.position;
    const there = await walk(bot, { x: at.x + Math.cos(way) * HOP, y: at.y, z: at.z + Math.sin(way) * HOP }, 8, "wherever there is something to eat", ctx);
    if (!there) way += 2; // water or a cliff: another way next time
    if (!stopped()) r = await items.roamFeed(ctx, roam);
  }
  return r;
}
