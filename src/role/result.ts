/** Small helpers shared by the bot-bound chores. */
import type { StepResult } from "../jobs/types.js";
import type { FailureKind, Step } from "../planner/types.js";

const STEP: Step = { op: "place_station", block: "crafting_table" }; // failures need a step; chores have none
export const ok = (detail: string): StepResult => ({ ok: true, detail });
export const fail = (kind: FailureKind, detail: string): StepResult => ({ ok: false, failure: { kind, step: STEP, detail: detail.slice(0, 240), attempts: 1 } });

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
