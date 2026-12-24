import { describe, expect, it, vi } from "vitest";
import { anyWood, ItemWorker } from "./item-work.js";

const herd = vi.hoisted(() => ({ value: {} as Record<string, { count: number; nearest: number }> }));
vi.mock("../skills/hunting.js", async (orig) => ({ ...(await orig<object>()), huntableCounts: () => herd.value }));
vi.mock("../jobs/steps/util.js", async (orig) => ({
  ...(await orig<object>()),
  itemCount: (bot: { bag: Record<string, number> }, item: string) => bot.bag[item] ?? 0,
}));
vi.mock("./berries.js", async (orig) => ({ ...(await orig<object>()), pickBerries: async () => 0 }));

describe("feeding", () => {
  it("meat it already carried is no find: a hunt that brings nothing has failed", async () => {
    herd.value = { sheep: { count: 3, nearest: 4 } };
    const bag: Record<string, number> = { mutton: 1 };
    const bot = { username: "T", food: 14, bag };
    const w = new ItemWorker(bot as never, "T") as unknown as { pursue: unknown; feedWithin: (e: () => boolean, c: object, a: boolean) => Promise<{ ok: boolean }> };
    const ctx = { signal: new AbortController().signal, deadline: Date.now() + 60_000 };
    w.pursue = async () => ({ ok: false, failure: { kind: "no_source", detail: "", attempts: 1 } });
    expect((await w.feedWithin(() => false, ctx, false)).ok).toBe(false);
    w.pursue = async () => { bag["mutton"] = 2; return { ok: false, failure: { kind: "no_source", detail: "", attempts: 1 } }; };
    expect((await w.feedWithin(() => false, ctx, false)).ok).toBe(true);
  });
});

const oak = { item: "oak_log", blocks: ["oak_log"] };

describe("anyWood", () => {
  it("any tree will do for tools and torches", () => {
    const s = anyWood(oak, [{ item: "stone_axe", count: 1 }] as never);
    expect(s.blocks).toContain("jungle_log");
    expect(s.blocks).toContain("oak_log");
    expect(s.blocks).not.toContain("crimson_stem");
  });
  it("keeps to the wood a goal asks for, and leaves other blocks alone", () => {
    expect(anyWood(oak, [{ item: "oak_fence", count: 40 }] as never)).toBe(oak);
    const stone = { item: "cobblestone", blocks: ["stone"] };
    expect(anyWood(stone, [{ item: "stone_axe", count: 1 }] as never)).toBe(stone);
  });
});
