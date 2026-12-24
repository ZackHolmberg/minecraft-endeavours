/**
 * An item chore: plan and carry out a small goal inside the leash. Deliberately not the job runner's goal loop: that one
 * widens, explores and relocates to satisfy a player; a chore that can't be done right here is simply not done now.
 * All world access is injected.
 */
import { parsePos, type ExcludeFn } from "../jobs/exhausted.js";
import type { ChoreRunContext, StepRunContext } from "../jobs/runner.js";
import type { JobStepFailure, StepResult } from "../jobs/types.js";
import { describeStep } from "../jobs/describe.js";
import { stepOutputItem } from "../jobs/describe.js";
import type { FailureKind, Goal, Plan, PlanOptions, Step, WorldView } from "../planner/types.js";

const MAX_PLANS = 4;
/** A gather that has added nothing to the inventory for this long is stuck. */
const STALL_MS = 45_000;
/** Don't start another step with less time than this left. */
const MIN_STEP_MS = 5_000;
const MAX_EXPLORES = 2;
const MIN_EXPLORE_MS = 60_000;

export interface ItemChoreDeps {
  buildView: (goals: Goal[], exclude: ExcludeFn) => Promise<WorldView>;
  plan: (goals: Goal[], view: WorldView, opts: PlanOptions) => Plan;
  execute: (step: Step, ctx: StepRunContext) => Promise<StepResult>;
  countItem: (item: string) => number;
  totalItems: () => number;
  /** Extra say on a plan, e.g. "that furnace is somebody's". Returns the objection. */
  veto?: (plan: Plan) => string | null;
  onStep?: (step: Step, ok: boolean) => void;
  /** Go and look for a source that isn't in view (roles that aren't tied to a group). True: something turned up, plan again. */
  explore?: (step: Extract<Step, { op: "gather" }>, ctx: StepRunContext) => Promise<boolean>;
  now?: () => number;
}

const NO_STEP: Step = { op: "place_station", block: "crafting_table" };
const failed = (kind: FailureKind, detail: string, step: Step = NO_STEP): StepResult => ({ ok: false, failure: { kind, step, detail: detail.slice(0, 240), attempts: 1 } });

export async function runItemChore(deps: ItemChoreDeps, goals: Goal[], exclude: ExcludeFn, radius: number, ctx: ChoreRunContext): Promise<StepResult> {
  const now = deps.now ?? Date.now;
  const bad = new Set<string>();
  const skip: ExcludeFn = (x, y, z) => bad.has(`${x},${y},${z}`) || exclude(x, y, z);
  let last: StepResult | null = null;
  let explored = 0;
  for (let round = 0; round < MAX_PLANS; round++) {
    const view = await deps.buildView(goals, skip);
    if (ctx.signal.aborted) return failed("cancelled", "stopped");
    // containers left out: what is in the chests around here belongs to somebody
    const plan = deps.plan(goals, { ...view, containers: [] }, { bounded: true, speedups: false });
    const missing = plan.unresolved[0];
    if (missing) return failed("no_source", `${missing.item}: ${missing.reason}`);
    if (plan.steps.length === 0) return { ok: true, detail: "done" };
    const hidden = plan.steps.find((s) => s.op === "gather" && s.searchHint);
    if (hidden) {
      const item = stepOutputItem(hidden);
      if (deps.explore && hidden.op === "gather" && explored++ < MAX_EXPLORES && ctx.deadline - now() > MIN_EXPLORE_MS) {
        ctx.progress(`looking for ${item}`);
        if (await deps.explore(hidden, { signal: ctx.signal, radius, baseline: deps.countItem(item), jobId: ctx.jobId, exclude: skip })) continue;
        if (ctx.signal.aborted) return failed("cancelled", "stopped", hidden);
      }
      return failed("no_source", `no ${item} in reach${deps.explore ? "" : " of the group"}`, hidden);
    }
    const objection = deps.veto?.(plan);
    if (objection) return failed("station_unavailable", objection);

    last = null;
    for (const step of plan.steps) {
      if (ctx.signal.aborted) return failed("cancelled", "stopped", step);
      if (ctx.deadline - now() < MIN_STEP_MS) return failed("timeout", `ran out of time before: ${describeStep(step)}`, step);
      ctx.progress(describeStep(step));
      const res = await runStep(deps, step, skip, radius, ctx, now);
      deps.onStep?.(step, res.ok);
      if (res.ok) continue;
      if (ctx.signal.aborted || now() >= ctx.deadline) return res;
      last = res;
      const f = res.failure as JobStepFailure;
      for (const k of f.positions ?? []) if (parsePos(k)) bad.add(k);
      if (f.kind === "inventory_full" || f.kind === "died") return res;
      break; // plan again from what we have now, without the blocks that couldn't be reached
    }
  }
  return last ?? failed("timeout", "still not done after several plans");
}

async function runStep(deps: ItemChoreDeps, step: Step, exclude: ExcludeFn, radius: number, ctx: ChoreRunContext, now: () => number): Promise<StepResult> {
  let stalled = false;
  let lastTotal = deps.totalItems();
  let lastAt = now();
  const watch = step.op !== "gather" ? null : setInterval(() => {
    const n = deps.totalItems();
    if (n > lastTotal) lastAt = now();
    lastTotal = n;
    if (!stalled && now() - lastAt > STALL_MS) {
      stalled = true;
      ctx.requestStop();
    }
  }, 1_000);
  try {
    const res = await deps.execute(step, { signal: ctx.signal, radius, baseline: deps.countItem(stepOutputItem(step)), jobId: ctx.jobId, exclude });
    if (stalled && !res.ok) return { ok: false, failure: { ...res.failure, kind: "unreachable", detail: `nothing gained for ${STALL_MS / 1000}s: ${res.failure.detail}`.slice(0, 240) } };
    return res;
  } catch (err) {
    return failed("internal", `step crashed: ${err instanceof Error ? err.message : String(err)}`, step);
  } finally {
    if (watch) clearInterval(watch);
  }
}
