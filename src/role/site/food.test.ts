import { describe, expect, it } from "vitest";
import type { StepResult } from "../../jobs/types.js";
import { findFood } from "./food.js";

const none = { ok: false, failure: { kind: "no_source", detail: "no animals", attempts: 1 } } as unknown as StepResult;
const got: StepResult = { ok: true, detail: "got 2 raw beef" };

function setup(results: StepResult[], left = 480_000, hops?: number) {
  const walks: Array<{ x: number; z: number }> = [];
  const bot = { username: "food-test", entity: { position: { x: 0, y: 64, z: 0 } } };
  const ctx = { signal: new AbortController().signal, deadline: Date.now() + left };
  const items = { roamFeed: async () => results.shift() ?? none };
  const walk = async (_b: unknown, to: { x: number; z: number }) => (walks.push(to), true);
  return { walks, run: () => findFood(bot as never, items, {}, ctx as never, hops, walk as never) };
}

describe("findFood", () => {
  it("eats what is in view without going anywhere", async () => {
    const t = setup([got]);
    expect(await t.run()).toBe(got);
    expect(t.walks).toHaveLength(0);
  });
  it("walks on until there is something, and gives up after a few hops", async () => {
    const t = setup([none, none, got]);
    expect(await t.run()).toBe(got);
    expect(t.walks).toHaveLength(2);
    const u = setup([]);
    expect((await u.run()).ok).toBe(false);
    expect(u.walks).toHaveLength(4);
  });
  it("takes only what is in view when told not to walk", async () => {
    const t = setup([none, got], undefined, 0);
    expect((await t.run()).ok).toBe(false);
    expect(t.walks).toHaveLength(0);
  });
  it("stays when there is no time left for a walk", async () => {
    const t = setup([none, got], 60_000);
    expect((await t.run()).ok).toBe(false);
    expect(t.walks).toHaveLength(0);
  });
});
