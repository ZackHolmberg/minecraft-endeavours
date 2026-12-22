import { describe, expect, it } from "vitest";
import type { ChoreRunContext, StepRunContext } from "../jobs/runner.js";
import type { StepResult } from "../jobs/types.js";
import { plan as planGoals } from "../planner/plan.js";
import type { Step, WorldView } from "../planner/types.js";
import { BASE_CLEARANCE, boundsExclude, type BoundsInput } from "./bounds.js";
import { runItemChore, type ItemChoreDeps } from "./item-chore.js";
import { itemNeeds } from "./needs.js";

const labels = (inv: Record<string, number>, free = 20) => itemNeeds(inv, free).map((n) => n.key);

describe("itemNeeds", () => {
  it("climbs the ladder: stone tools, iron one at a time, then the stockpile", () => {
    expect(labels({})).toEqual(["stone-tools", "stock:#log", "stock:dirt"]);
    const stone = { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1 };
    expect(labels(stone)).toEqual(["iron", "stock:cobblestone", "stock:#log", "stock:dirt"]);
    expect(itemNeeds({ ...stone, iron_pickaxe: 1 }, 20)[0]!.goals).toEqual([{ item: "iron_sword", count: 1 }]);
    expect(itemNeeds({ ...stone, diamond_pickaxe: 1, iron_sword: 1 }, 20)[0]!.goals).toEqual([{ item: "shield", count: 1 }]);
    expect(itemNeeds({ ...stone, diamond_pickaxe: 1, iron_sword: 1, shield: 1 }, 20)[0]!.goals).toEqual([{ item: "iron_chestplate", count: 1 }]);
    expect(itemNeeds({ stone_pickaxe: 1, iron_sword: 1 }, 20)[0]).toMatchObject({ label: "making a stone axe" });
  });
  it("refills a stock only once it has dropped well below the target, any wood counts, and never into a full bag", () => {
    const kit = { shield: 1, diamond_pickaxe: 1, diamond_sword: 1, diamond_axe: 1, diamond_chestplate: 1, diamond_leggings: 1, diamond_helmet: 1, diamond_boots: 1 };
    expect(labels({ ...kit, cobblestone: 48, oak_log: 6, birch_log: 6, dirt: 24 })).toEqual([]);
    expect(labels({ ...kit, cobblestone: 47, oak_log: 11, dirt: 24 })).toEqual(["stock:cobblestone", "stock:#log"]);
    expect(labels(kit, 3)).toEqual([]);
    expect(labels({}, 1)).toEqual([]);
  });
});

describe("boundsExclude", () => {
  const input = (over: Partial<BoundsInput> = {}): BoundsInput => ({ members: () => [{ x: 0.5, y: 64, z: 0.5 }], radius: 32, bases: [], built: [], underground: () => false, nameAt: () => "stone", ...over });

  it("keeps to the leash, off the players' toes, and near the surface", () => {
    const ex = boundsExclude(input());
    expect(ex(20, 62, 0)).toBe(false);
    expect(ex(40, 62, 0)).toBe(true);
    expect(ex(2, 63, 0)).toBe(true);
    expect(ex(10, 50, 0)).toBe(true);
    expect(boundsExclude(input({ underground: () => true }))(10, 50, 0)).toBe(false);
  });
  it("leaves the ground around bases and buildings alone", () => {
    expect(boundsExclude(input({ bases: [{ x: 20, y: 64, z: 0 }] }))(20 - BASE_CLEARANCE + 1, 63, 0)).toBe(true);
    const wall = [0, 1, 2].map((i) => ({ x: 20, y: 64 + i, z: 0 }));
    expect(boundsExclude(input({ built: wall }))(16, 63, 2)).toBe(true);
    expect(boundsExclude(input({ built: wall }))(-10, 63, 0)).toBe(false);
    expect(boundsExclude(input({ built: wall.slice(0, 2) }))(16, 63, 2)).toBe(false); // a stray plank or two is not a house
  });
  it("someone up a tree or on a tower: depth counts from the ground down there", () => {
    const nameAt = (_x: number, y: number) => (y > 60 ? "oak_leaves" : y > 50 ? "air" : "stone");
    const ex = boundsExclude(input({ members: () => [{ x: 0.5, y: 64, z: 0.5 }], nameAt }));
    expect(ex(10, 48, 0)).toBe(false);
    expect(ex(10, 39, 0)).toBe(true);
    expect(boundsExclude(input({ nameAt: (_x, y) => (y > 50 ? "air" : "water") }))(10, 48, 0)).toBe(true);
  });
  it("only takes ore it could see, unless the group is underground", () => {
    const buried = (x: number, y: number, z: number) => (x === 10 && y === 60 && z === 0 ? "iron_ore" : "stone");
    const open = (x: number, y: number, z: number) => (x === 10 && y === 61 && z === 0 ? "air" : buried(x, y, z));
    expect(boundsExclude(input({ nameAt: buried }))(10, 60, 0)).toBe(true);
    expect(boundsExclude(input({ nameAt: open }))(10, 60, 0)).toBe(false);
    expect(boundsExclude(input({ nameAt: buried, underground: () => true }))(10, 60, 0)).toBe(false);
  });
});

describe("runItemChore", () => {
  /** A tiny world: steps succeed by adding their output, unless `fail` says otherwise. */
  function rig(nearby: string[], opts: { inv?: Record<string, number>; chest?: Record<string, number>; fail?: (s: Step, n: number) => StepResult | null; veto?: ItemChoreDeps["veto"] } = {}) {
    const inv: Record<string, number> = { ...opts.inv };
    const ran: string[] = [];
    const ctxs: StepRunContext[] = [];
    const deps: ItemChoreDeps = {
      buildView: async (): Promise<WorldView> => ({ inventory: { ...inv }, gameMode: "survival", nearbyBlocks: Object.fromEntries(nearby.map((n) => [n, { count: 8, nearest: 5 }])), stations: { crafting_table: true, furnace: true }, containers: opts.chest ? [{ pos: { x: 3, y: 64, z: 3 }, items: opts.chest }] : [], position: { x: 0, y: 64, z: 0 }, dimension: "overworld" }),
      plan: planGoals,
      execute: async (step, sctx) => {
        ctxs.push(sctx);
        ran.push(`${step.op}:${step.op === "gather" || step.op === "craft" ? step.item : "x"}`);
        const f = opts.fail?.(step, ran.length);
        if (f) return f;
        if (step.op === "gather" || step.op === "craft") inv[step.item] = (inv[step.item] ?? 0) + step.count;
        return { ok: true, detail: "" };
      },
      countItem: (i) => inv[i] ?? 0,
      totalItems: () => Object.values(inv).reduce((a, b) => a + b, 0),
      ...(opts.veto ? { veto: opts.veto } : {}),
    };
    const ctl = new AbortController();
    const ctx: ChoreRunContext = { signal: ctl.signal, jobId: "j", deadline: Date.now() + 60_000, record: () => {}, progress: () => {}, requestStop: () => {} };
    return { deps, ctx, ctl, ran, ctxs, inv };
  }
  const never = () => false;

  it("gathers what is missing and stops when it holds enough", async () => {
    const h = rig(["stone"], { inv: { stone_pickaxe: 1, cobblestone: 40 } });
    expect(await runItemChore(h.deps, [{ item: "cobblestone", count: 64 }], never, 48, h.ctx)).toMatchObject({ ok: true });
    expect(h.ran).toEqual(["gather:cobblestone"]);
    expect(h.inv.cobblestone).toBe(64);
  });

  it("does nothing at all when the source is out of reach, and never takes from a chest", async () => {
    const h = rig([], { inv: { stone_pickaxe: 1 }, chest: { iron_pickaxe: 1, cobblestone: 64 } });
    expect(await runItemChore(h.deps, [{ item: "iron_pickaxe", count: 1 }], never, 48, h.ctx)).toMatchObject({ ok: false, failure: { kind: "no_source" } });
    expect(h.ran).toEqual([]);
  });

  it("plans around blocks it could not reach, a limited number of times", async () => {
    const fail = (s: Step): StepResult => ({ ok: false, failure: { kind: "unreachable", step: s, detail: "wall", attempts: 1, positions: ["7,60,7"] } as never });
    const once = rig(["stone"], { inv: { stone_pickaxe: 1 }, fail: (s, n) => (n === 1 ? fail(s) : null) });
    expect((await runItemChore(once.deps, [{ item: "cobblestone", count: 8 }], never, 48, once.ctx)).ok).toBe(true);
    expect(once.ctxs[1]!.exclude!(7, 60, 7)).toBe(true);
    const always = rig(["stone"], { inv: { stone_pickaxe: 1 }, fail });
    expect((await runItemChore(always.deps, [{ item: "cobblestone", count: 8 }], never, 48, always.ctx)).ok).toBe(false);
    expect(always.ran.length).toBeLessThanOrEqual(4);
  });

  it("obeys a veto, a stop and the deadline", async () => {
    const v = rig(["stone"], { inv: { stone_pickaxe: 1 }, veto: () => "not mine" });
    expect(await runItemChore(v.deps, [{ item: "cobblestone", count: 8 }], never, 48, v.ctx)).toMatchObject({ ok: false, failure: { detail: "not mine" } });
    const s = rig(["stone"], { inv: { stone_pickaxe: 1 } });
    s.ctl.abort();
    expect(await runItemChore(s.deps, [{ item: "cobblestone", count: 8 }], never, 48, s.ctx)).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    const d = rig(["stone"], { inv: { stone_pickaxe: 1 } });
    d.ctx.deadline = Date.now();
    expect(await runItemChore(d.deps, [{ item: "cobblestone", count: 8 }], never, 48, d.ctx)).toMatchObject({ ok: false, failure: { kind: "timeout" } });
    expect([...v.ran, ...s.ran, ...d.ran]).toEqual([]);
  });
});
