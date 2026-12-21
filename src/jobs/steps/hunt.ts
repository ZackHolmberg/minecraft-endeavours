/** hunt: kill farm animals and pick up what they drop, verified by inventory delta. */
import { hunt } from "../../skills/hunting.js";
import type { Step } from "../../planner/types.js";
import type { StepResult } from "../types.js";
import { cancelled, fail, itemCount, ok, tracked, type StepEnv } from "./util.js";

type Hunt = Extract<Step, { op: "hunt" }>;
const HUNT_RADIUS = 48;

export async function huntStep({ bot, ctx }: StepEnv, step: Hunt): Promise<StepResult> {
  const target = ctx.baseline + step.count;
  const have = (): number => itemCount(bot, step.item);
  if (have() >= target) return ok(`already have ${step.item}`);
  const params = { kinds: step.mobs, maxDist: Math.min(HUNT_RADIUS, ctx.radius), ...(ctx.exclude ? { exclude: ctx.exclude } : {}), enough: () => have() >= target };
  const r = await tracked(bot, "hunt", params, (p) => hunt(bot, p));
  if (ctx.signal.aborted) return cancelled(step);
  if (have() >= target) return ok(`got ${have() - ctx.baseline} ${step.item}`);
  const wasStopped = (r.state as { cancelled?: boolean } | undefined)?.cancelled === true;
  return fail(step, wasStopped ? "cancelled" : "no_source", `${r.message} (have ${have() - ctx.baseline}/${step.count} ${step.item})`);
}
