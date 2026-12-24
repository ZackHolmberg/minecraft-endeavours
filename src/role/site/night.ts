/** Getting through the night without a group: a free bed near its place, else dug in. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { createNightDeps } from "../../jobs/steps/night.js";
import { tracked } from "../../jobs/steps/util.js";
import type { ChoreRunContext } from "../../jobs/runner.js";
import type { StepResult } from "../../jobs/types.js";
import { placeFromInventoryNearby } from "../../skills/place-helper.js";
import { sleepIn } from "../../skills/survival.js";
import { getBotState } from "../../state/index.js";
import { isIndoors } from "../indoors.js";
import { fail, ok, sleepAbortable } from "../result.js";
import type { P3 } from "../types.js";
import { flatDist, stoppedFn } from "./travel.js";

/** Head for bed from here; beds work from ~12540. */
export const DUSK = 12_300;
export const DAWN = 23_500;
const BED_OPENS = 12_560;
const BED_TRIES = 4;

export const isNight = (timeOfDay: number | undefined): boolean => typeof timeOfDay === "number" && timeOfDay >= DUSK && timeOfDay < DAWN;

export function bedsNear(bot: Bot, at: P3, radius: number): Vec3[] {
  const ids = bot.registry.blocksArray.filter((b) => b.name.endsWith("_bed")).map((b) => b.id);
  return bot
    .findBlocks({ point: new Vec3(at.x, at.y, at.z), matching: ids, maxDistance: radius + 8, count: 64 })
    .filter((p) => flatDist(p, at) <= radius);
}

/** A bed under a roof with walls around it: somebody's (or a village's) house. */
export const housedBed = (bot: Bot, at: P3, radius: number): Vec3 | null => bedsNear(bot, at, radius).find((p) => isIndoors((q) => bot.blockAt(q, false), p)) ?? null;

const isFree = (bot: Bot, p: Vec3): boolean => String(bot.blockAt(p)?.getProperties()["occupied"]) !== "true";

/** Until morning. `radius`: how far around `home` it may use a bed. */
export async function spendNight(bot: Bot, home: P3, radius: number, ctx: ChoreRunContext): Promise<StepResult> {
  const stopped = stoppedFn(bot, ctx);
  getBotState(bot.username)?.cancellation.begin();
  const dark = (): boolean => isNight(bot.time?.timeOfDay);
  let bed = bedsNear(bot, home, radius).find((p) => isFree(bot, p)) ?? null;
  if (!bed) {
    const held = bot.inventory.items().find((i) => i.name.endsWith("_bed"));
    if (held && (await placeFromInventoryNearby(bot, held.name)).ok) bed = bedsNear(bot, bot.entity.position, 6)[0] ?? null;
  }
  let why = "";
  for (let i = 0; bed && i < BED_TRIES && dark() && !stopped(); i++) {
    while ((bot.time?.timeOfDay ?? 0) < BED_OPENS && dark() && !stopped()) await sleepAbortable(500, ctx.signal);
    const r = await tracked(bot, "sleepIn", { pos: bed }, (a) => sleepIn(bot, a));
    if (!r.ok) {
      why = r.message;
      await sleepAbortable(3_000, ctx.signal); // a mob nearby: the defend reflex gets a moment
      continue;
    }
    try {
      while (bot.isSleeping && !stopped() && dark() && Date.now() < ctx.deadline - 2_000) await sleepAbortable(500, ctx.signal);
    } finally {
      if (bot.isSleeping) await bot.wake().catch(() => {});
    }
    if (!dark()) return ok("slept through the night");
  }
  if (stopped()) return fail("cancelled", "stopped");
  if (!dark()) return ok("it's morning");
  const night = createNightDeps(bot);
  const plan = night.planPocket?.() ?? null;
  if (!plan || !night.digInThrough) return fail("no_site", `nowhere to spend the night${why ? ` (${why})` : ""}`);
  ctx.progress("dug in for the night");
  return night.digInThrough(plan, { signal: ctx.signal, jobId: ctx.jobId, radius: 0, baseline: 0 });
}
