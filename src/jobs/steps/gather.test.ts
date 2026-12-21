import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ maxCount: number }> = [];
let held = 0;
let script: Array<() => { ok: boolean; message: string; state?: unknown }> = [];

vi.mock("../../skills/world.js", () => ({
  mineBlocks: async (_bot: unknown, p: { maxCount: number }) => {
    calls.push(p);
    return script.shift()!();
  },
}));
vi.mock("./util.js", async (orig) => ({
  ...(await orig<typeof import("./util.js")>()),
  itemCount: () => held,
  tracked: (_bot: unknown, _name: string, params: unknown, fn: (p: unknown) => unknown) => fn(params),
}));

const { gatherStep } = await import("./gather.js");
const step = { op: "gather" as const, item: "wheat_seeds", count: 5, blocks: ["short_grass"] };
const env = () => ({ bot: {}, ctx: { signal: new AbortController().signal, radius: 64, baseline: 0, jobId: "j" } }) as never;

describe("gatherStep", () => {
  beforeEach(() => {
    calls.length = 0;
    held = 0;
  });

  it("a stopped call ends the step even when it gained something (no second mineBlocks under the recovery step)", async () => {
    script = [() => ((held = 1), { ok: true, message: "mining cancelled: collected 1 wheat_seeds (mined 20)", state: { cancelled: true } })];
    const r = await gatherStep(env(), step as never);
    expect(calls).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
  });

  it("a short but uncancelled call goes again for the rest", async () => {
    script = [() => ((held = 2), { ok: true, message: "collected 2" }), () => ((held = 5), { ok: true, message: "collected 3" })];
    const r = await gatherStep(env(), step as never);
    expect(calls.map((c) => c.maxCount)).toEqual([5, 3]);
    expect(r.ok).toBe(true);
  });
});
