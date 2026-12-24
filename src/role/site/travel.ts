/** Getting back to a place, however far: up out of the ground if need be, then overland in legs. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import type { ChoreRunContext } from "../../jobs/runner.js";
import type { StepResult } from "../../jobs/types.js";
import { tracked } from "../../jobs/steps/util.js";
import { goTo } from "../../skills/movement.js";
import { navigate } from "../../skills/navigation.js";
import { getBotState } from "../../state/index.js";
import { deepUnder } from "../item-work.js";
import { fail, ok } from "../result.js";
import type { P3 } from "../types.js";

const { goals } = pathfinderPkg;

const HOP = 40;
const HOP_MS = 25_000;
/** Legs in a row that got nowhere before giving up. */
const MAX_BAD_HOPS = 4;
/** Turns tried after a leg that failed, in radians. */
const DETOURS = [0, 0.8, -0.8, 1.5];
/** From here a path to the exact spot can be planned in one go. */
const DIRECT = 32;
const SURFACE_TRIES = 3;

/** Stopped from outside: the job was cancelled, or the runner's own timeout raised the stop flag. */
export const stoppedFn = (bot: Bot, ctx: Pick<ChoreRunContext, "signal">) => (): boolean => ctx.signal.aborted || getBotState(bot.username)?.cancellation.isRequested() === true;

export const flatDist = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(a.x - b.x, a.z - b.z);

/** Walk in legs until within `near` blocks of `to` (seen from above), or `enough` says so. True when it got there. */
export async function walkLegs(bot: Bot, to: P3, near: number, what: string, ctx: ChoreRunContext, enough: () => boolean = () => false): Promise<boolean> {
  const stopped = stoppedFn(bot, ctx);
  const left = (): number => flatDist(to, bot.entity.position);
  let bad = 0;
  while (!stopped() && !enough() && left() > near && bad < MAX_BAD_HOPS && Date.now() < ctx.deadline - HOP_MS) {
    const me = bot.entity.position.clone();
    const before = left();
    const at = Math.atan2(to.z - me.z, to.x - me.x) + DETOURS[bad]!;
    const hop = Math.min(HOP, before);
    const x = Math.round(me.x + Math.cos(at) * hop);
    const z = Math.round(me.z + Math.sin(at) * hop);
    ctx.progress(`walking back to ${what}, ${Math.round(before)} blocks to go`);
    await navigate(bot, new goals.GoalNearXZ(x, z, 4), { label: `the way back to ${what}`, target: new Vec3(x, me.y, z), timeoutMs: HOP_MS, escape: "none" });
    bad = left() < before - 8 ? 0 : bad + 1;
  }
  return enough() || left() <= near;
}

/** All the way to `to`, from anywhere. */
export async function travelTo(bot: Bot, to: P3, near: number, what: string, ctx: ChoreRunContext): Promise<StepResult> {
  const stopped = stoppedFn(bot, ctx);
  getBotState(bot.username)?.cancellation.begin();
  const here = (): Vec3 => bot.entity.position;
  if (here().distanceTo(new Vec3(to.x, to.y, to.z)) <= near) return ok(`at ${what}`);
  // out of a cave or a mine first; when the place itself is down here, just walk
  for (let i = 0; i < SURFACE_TRIES && !stopped() && deepUnder(bot, here()) && (flatDist(here(), to) > DIRECT || Math.abs(to.y - here().y) > 8); i++) {
    ctx.progress(`climbing out, on the way to ${what}`);
    const r = await tracked(bot, "goTo", { target: "surface" }, () => goTo(bot, { target: { kind: "surface" } }));
    if (r.ok) break;
  }
  if (!stopped()) await walkLegs(bot, to, DIRECT, what, ctx);
  if (stopped()) return fail("cancelled", "stopped");
  const target = new Vec3(Math.floor(to.x), Math.floor(to.y), Math.floor(to.z));
  const r = await navigate(bot, new goals.GoalNear(target.x, target.y, target.z, near), { label: what, target, thinkTimeoutMs: 10_000 });
  if (stopped()) return fail("cancelled", "stopped");
  return r.ok ? ok(`at ${what}`) : fail("unreachable", r.message);
}
