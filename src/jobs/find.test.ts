import { describe, expect, it } from "vitest";
import type { TelemetryInput } from "../observability/telemetry.js";
import { formatJobEvent, jobContextLines, jobLabel } from "./describe.js";
import { candKey, FIND_MAX_FROM_START, isMineableFindTarget, mineRefusal, planFind, rankFindCandidates, resolveFindTarget } from "./find.js";
import { JobRunner, findToolSpec, type FindRunContext, type RunnerDeps } from "./runner.js";
import { digTimeoutFor } from "./explore.js";
import type { Step } from "../planner/types.js";
import type { ToolPrep } from "../planner/plan.js";
import { find as findTool, shouldCancelJobFor } from "./tools.js";
import { registerJobRunner, unregisterJobRunner } from "./registry.js";
import type { Bot } from "mineflayer";
import type { FindOutcome, FindState, Job } from "./types.js";

const known = (b: string): boolean => /^(diamond_ore|deepslate_diamond_ore|iron_ore|deepslate_iron_ore|coal_ore|deepslate_coal_ore|oak_log|lapis_ore|deepslate_lapis_ore|sand)$/.test(b);

describe("resolveFindTarget / planFind", () => {
  it("expands ore words and either variant to both blocks; plain blocks stay as they are", () => {
    for (const w of ["diamond", "Diamonds", "diamond ore", "diamond_ore", "deepslate_diamond_ore", "minecraft:diamond_ore"]) {
      expect(resolveFindTarget(w, known), w).toEqual({ name: "diamond_ore", blocks: ["diamond_ore", "deepslate_diamond_ore"] });
    }
    expect(resolveFindTarget("iron", known)?.blocks).toEqual(["iron_ore", "deepslate_iron_ore"]);
    expect(resolveFindTarget("lapis", known)?.name).toBe("lapis_ore");
    expect(resolveFindTarget("oak_log", known)).toEqual({ name: "oak_log", blocks: ["oak_log"] });
    expect(resolveFindTarget("sand", known)?.blocks).toEqual(["sand"]);
    expect(resolveFindTarget("unobtainium", known)).toBeNull();
    expect(resolveFindTarget("  ", known)).toBeNull();
  });
  it("deep ores are dug for (with their Y band), coal / logs / sand are surface searches", () => {
    expect(planFind(["diamond_ore", "deepslate_diamond_ore"])).toEqual({ kind: "underground", yRange: [-64, -48] });
    expect(planFind(["iron_ore"]).kind).toBe("underground");
    expect(planFind(["coal_ore", "deepslate_coal_ore"]).kind).toBe("surface");
    expect(planFind(["oak_log"])).toEqual({ kind: "surface" });
  });
});

describe("rankFindCandidates", () => {
  const here = { x: 0, y: 64, z: 0 };
  it("cheapest first: digging 110 blocks down costs more than walking 100", () => {
    const r = rankFindCandidates([{ x: 100, y: 64, z: 0 }, { x: 10, y: -50, z: 0 }, { x: 0, y: 60, z: 30 }], here, here, new Set());
    expect(r.map((c) => [c.x, c.y])).toEqual([[0, 60], [100, 64], [10, -50]]);
  });
  it("drops dead candidates and anything beyond the 250-block cap from the start; remembered sightings get a small bonus", () => {
    const dead = new Set([candKey({ x: 5, y: 64, z: 0 })]);
    const r = rankFindCandidates(
      [{ x: 5, y: 64, z: 0 }, { x: FIND_MAX_FROM_START + 1, y: 64, z: 0 }, { x: 40, y: 64, z: 0 }, { x: 33, y: 64, z: 0 }, { x: 40, y: 64, z: 5, known: true }],
      here,
      here,
      dead,
    );
    expect(r.map((c) => [c.x, c.z])).toEqual([[40, 5], [33, 0], [40, 0]]);
    expect(r[0]!.known).toBe(true);
  });
  it("the cap is measured from where the find began, not from the bot", () => {
    const r = rankFindCandidates([{ x: 400, y: 64, z: 0 }], { x: 300, y: 64, z: 0 }, { x: 300, z: 0 }, new Set());
    expect(r).toHaveLength(1);
  });
});

interface H {
  runner: JobRunner;
  events: TelemetryInput[];
  ended: Job[];
  stops: number;
  ctxs: FindRunContext[];
  specs: FindState[];
  resolve: (o: FindOutcome) => void;
  /** Order of what ran: "step:<item>" for tool-prep steps, "find" when the search started. */
  order: string[];
}

function harness(opts: { find?: boolean; prep?: ToolPrep; failStep?: string } = {}): H {
  const h: H = { events: [], ended: [], stops: 0, ctxs: [], specs: [], resolve: () => {}, runner: null as never, order: [] };
  const deps: RunnerDeps = {
    username: "bot",
    // a tool that keeps failing is still missing on every re-plan
    plan: () => (opts.failStep && opts.prep ? opts.prep.plan : { goals: [], steps: [], rawNeeds: {}, unresolved: [], summary: "" }),
    buildView: async () => ({}) as never,
    execute: async (step: Step) => {
      h.order.push(`step:${"item" in step ? step.item : step.op}`);
      if (opts.failStep && "item" in step && step.item === opts.failStep) return { ok: false, failure: { kind: "unreachable", step, detail: "stuck in a hole", attempts: 1 } };
      return { ok: true, detail: "ok" };
    },
    explore: async () => ({ found: false, detail: "" }),
    countItem: () => 0,
    ...(opts.prep ? { planFindTools: () => opts.prep! } : {}),
    requestStop: () => {
      h.stops++;
    },
    record: (e) => h.events.push(e),
    load: () => null,
    save: () => {},
    onEnd: (job) => h.ended.push(job),
    ...(opts.find === false
      ? {}
      : {
          find: {
            run: (spec, ctx) => {
              h.order.push("find");
              h.specs.push(spec);
              h.ctxs.push(ctx);
              return new Promise<FindOutcome>((resolve) => {
                h.resolve = resolve;
                ctx.signal.addEventListener("abort", () => resolve({ ok: false, kind: "cancelled", detail: "cancelled" }), { once: true });
              });
            },
          },
        }),
  };
  h.runner = new JobRunner(deps);
  return h;
}
const until = async (cond: () => boolean, ms = 2000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
};
const SPEC: FindState = { block: "diamond_ore", blocks: ["diamond_ore", "deepslate_diamond_ore"], action: "point", count: 1 };

describe("find job in the runner", () => {
  it("starts at once with a 10-minute cap, shows progress in the context, and stays out of the goal ledger path", async () => {
    const h = harness();
    const res = await h.runner.startFind({ ...SPEC }, "Alex");
    expect(res.ok).toBe(true);
    const job = h.runner.current()!;
    expect(job).toMatchObject({ kind: "find", status: "running", requestedBy: "Alex" });
    expect(h.events[0]).toMatchObject({ kind: "job_start", goals: [{ item: "find:diamond_ore", count: 1 }] });
    expect(h.ctxs[0]!.deadline - job.startedAt).toBe(10 * 60_000);
    h.ctxs[0]!.progress("digging down for diamond_ore (Y -64..-48)");
    const lines = jobContextLines(job, job.startedAt + 30_000);
    expect(lines[0]).toBe("looking for diamond_ore to point out (30s)");
    expect(lines.join("\n")).toContain("digging down");
    expect(jobLabel(job)).toBe("find diamond_ore (point)");
  });

  it("success: done, the position is stored, the event carries the coordinates and the action", async () => {
    const h = harness();
    await h.runner.startFind({ ...SPEC }, "Alex");
    h.resolve({ ok: true, detail: "standing next to diamond_ore at 20, -52, 10", found: { x: 20, y: -52, z: 10, block: "diamond_ore" } });
    await until(() => h.ended.length === 1);
    const job = h.runner.current()!;
    expect(job.status).toBe("done");
    expect(job.find!.found).toEqual({ x: 20, y: -52, z: 10, block: "diamond_ore" });
    const text = formatJobEvent(job)!;
    expect(text).toContain("[job finished] found diamond_ore at 20, -52, 10");
    expect(text).toContain("did not mine it");
    expect(text).toContain("requested by Alex");
  });

  it("mine and report texts differ", async () => {
    const mk = async (action: FindState["action"], result: string) => {
      const h = harness();
      await h.runner.startFind({ ...SPEC, action }, null);
      h.resolve({ ok: true, detail: result, found: { x: 1, y: 2, z: 3, block: "diamond_ore" } });
      await until(() => h.ended.length === 1);
      return formatJobEvent(h.runner.current()!)!;
    };
    expect(await mk("mine", "mined 2 diamond_ore (collected 2 diamond)")).toContain("mined 2 diamond_ore (collected 2 diamond)");
    expect(await mk("report", "diamond_ore at 1, 2, 3")).toContain("only the location");
  });

  it("failure: failed with the kind, the event tells Haiku not to loop; a block it found but couldn't mine keeps the position", async () => {
    const h = harness();
    await h.runner.startFind({ ...SPEC, action: "mine" }, "Alex");
    h.resolve({ ok: false, kind: "missing_tool", detail: "found diamond_ore at 1, 2, 3 but couldn't mine it: no iron pickaxe", found: { x: 1, y: 2, z: 3, block: "diamond_ore" } });
    await until(() => h.ended.length === 1);
    const job = h.runner.current()!;
    expect(job.status).toBe("failed");
    expect(job.failure).toMatchObject({ kind: "missing_tool" });
    expect(job.failure!.detail).toContain("it is at 1, 2, 3");
    const text = formatJobEvent(job)!;
    expect(text).toContain("[job failed] find diamond_ore (mine)");
    expect(text).toContain("don't call find again");
    expect(text).not.toContain("remaining plan");
  });

  it("a player stop / cancelJob / replacement cancels it quietly; death fails it", async () => {
    const h = harness();
    await h.runner.startFind({ ...SPEC }, null);
    h.runner.notifyStop("player");
    await until(() => h.runner.current()!.status === "cancelled");
    expect(h.ended).toHaveLength(0);
    expect(h.stops).toBeGreaterThan(0);
    await h.runner.startFind({ ...SPEC }, null);
    const first = h.runner.current()!;
    await h.runner.startFind({ ...SPEC, block: "iron_ore" }, null);
    expect(first.status).toBe("cancelled");
    h.runner.notifyStop("death");
    await until(() => h.ended.length === 1);
    expect(h.runner.current()!.failure).toMatchObject({ kind: "died" });
    expect(h.runner.current()!.failure!.detail).toContain("finding iron_ore");
  });

  it("find itself never auto-cancels a running job (it replaces it); an executor-less runner refuses", async () => {
    expect(shouldCancelJobFor("find", true)).toBe(false);
    const none = harness({ find: false });
    expect((await none.runner.startFind({ ...SPEC }, null)).ok).toBe(false);
  });
});

describe("find action mine: natural blocks only (live-polish review M3)", () => {
  it("allows terrain, ores and unstripped logs; refuses player-made blocks", () => {
    for (const n of ["stone", "dirt", "sand", "gravel", "coal_ore", "deepslate_diamond_ore", "ancient_debris_ore", "oak_log", "dark_oak_log", "oak_wood", "netherrack"]) {
      expect(isMineableFindTarget(n), n).toBe(true);
    }
    for (const n of ["chest", "trapped_chest", "barrel", "furnace", "blast_furnace", "crafting_table", "red_bed", "oak_sign", "lectern", "anvil", "beacon", "hopper", "shulker_box", "oak_planks", "stripped_oak_log", "cobblestone", "glass", "tnt", "bedrock", "spawner"]) {
      expect(isMineableFindTarget(n), n).toBe(false);
    }
    expect(mineRefusal({ name: "chest", blocks: ["chest"] })).toMatch(/natural blocks/);
    expect(mineRefusal({ name: "diamond_ore", blocks: ["diamond_ore", "deepslate_diamond_ore"] })).toBeNull();
  });

  it("the find skill refuses mine on a chest, but still points at or reports it", async () => {
    const started: unknown[] = [];
    await registerJobRunner("Finder", { startFind: async (spec: unknown) => (started.push(spec), { ok: true, jobId: "f1", message: "ok" }), dispose: async () => {} } as never);
    const bot = { username: "Finder", registry: { blocksByName: { chest: {}, diamond_ore: {}, deepslate_diamond_ore: {}, oak_log: {} } } } as unknown as Bot;
    try {
      const refused = await findTool(bot, { block: "chest", action: "mine" });
      expect(refused.ok).toBe(false);
      expect(refused.message).toMatch(/natural blocks/);
      expect(started).toHaveLength(0);
      expect((await findTool(bot, { block: "chest", action: "point" })).ok).toBe(true);
      expect((await findTool(bot, { block: "chest", action: "report" })).ok).toBe(true);
      expect((await findTool(bot, { block: "diamond", action: "mine", count: 2 })).ok).toBe(true);
      expect((await findTool(bot, { block: "oak_log", action: "mine" })).ok).toBe(true);
      expect(started).toHaveLength(4);
    } finally {
      await unregisterJobRunner("Finder");
    }
  });
});

describe("find tool prep: a pickaxe before digging (requirement vs speed-up)", () => {
  const prepPlan = (tool: string) => ({
    goals: [{ item: tool, count: 1 }],
    steps: [
      { op: "gather", item: "oak_log", count: 3, blocks: ["oak_log"], tool: null },
      { op: "craft", item: tool, count: 1, crafts: 1, table: true },
    ] as Step[],
    rawNeeds: { oak_log: 3 },
    unresolved: [],
    summary: `gather 3 oak_log → craft 1 ${tool} (2 steps)`,
  });

  it("runs the prep steps first, then searches; the job's goal is the tool and the event says it was made", async () => {
    const h = harness({ prep: { plan: prepPlan("stone_pickaxe"), tool: "stone_pickaxe", required: false, note: "speed-up" } });
    const res = await h.runner.startFind({ ...SPEC }, "Alex");
    expect(res.ok).toBe(true);
    expect(res.message).toContain("first make a stone_pickaxe (digging is much faster with it)");
    const job = h.runner.current()!;
    expect(job.goals).toEqual([{ item: "stone_pickaxe", count: 1 }]);
    expect(job.find!.prep).toEqual({ tool: "stone_pickaxe", required: false });
    await until(() => h.order.includes("find"));
    expect(h.order).toEqual(["step:oak_log", "step:stone_pickaxe", "find"]);
    h.resolve({ ok: true, detail: "standing next to it", found: { x: 1, y: -50, z: 2, block: "diamond_ore" } });
    await until(() => h.ended.length === 1);
    expect(formatJobEvent(h.runner.current()!)).toContain("I made a stone_pickaxe first");
  });

  it("an optional tool that can't be made is skipped after one retry: the search still runs and nothing claims it was made", async () => {
    const h = harness({ prep: { plan: prepPlan("stone_pickaxe"), tool: "stone_pickaxe", required: false, note: "speed-up" }, failStep: "stone_pickaxe" });
    await h.runner.startFind({ ...SPEC }, "Alex");
    await until(() => h.order.includes("find"));
    expect(h.order).toEqual(["step:oak_log", "step:stone_pickaxe", "step:stone_pickaxe", "find"]);
    h.resolve({ ok: true, detail: "standing next to it", found: { x: 1, y: -50, z: 2, block: "diamond_ore" } });
    await until(() => h.ended.length === 1);
    expect(h.runner.current()!.status).toBe("done");
    expect(formatJobEvent(h.runner.current()!)).not.toContain("I made a");
  });

  it("a required tool that can't be made ends the job without searching", async () => {
    const h = harness({ prep: { plan: prepPlan("iron_pickaxe"), tool: "iron_pickaxe", required: true, note: "needs iron" }, failStep: "iron_pickaxe" });
    await h.runner.startFind({ ...SPEC, action: "mine" }, null);
    await until(() => h.order.filter((o) => o === "step:iron_pickaxe").length >= 2);
    await until(() => h.ended.length === 1);
    expect(h.ended[0]!.status).toBe("failed");
    expect(h.order).not.toContain("find");
  });

  it("a required tool says so; one that can't be had refuses the find before any searching", async () => {
    const need = harness({ prep: { plan: prepPlan("iron_pickaxe"), tool: "iron_pickaxe", required: true, note: "needs iron" } });
    expect((await need.runner.startFind({ ...SPEC, action: "mine" }, null)).message).toContain("(needed to mine it)");

    const h = harness({ prep: { plan: { goals: [], steps: [], rawNeeds: {}, unresolved: [], summary: "" }, tool: "iron_pickaxe", required: true, refusal: "raw_iron: no_source", note: "x" } });
    const res = await h.runner.startFind({ ...SPEC, action: "mine" }, null);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/needs a iron_pickaxe and I can't get one \(raw_iron: no_source\)/);
    expect(h.runner.current()).toBeNull();
    expect(h.order).toEqual([]);
  });

  it("no prep steps: the search starts at once with the full 10 minutes", async () => {
    const h = harness({ prep: { plan: { goals: [], steps: [], rawNeeds: {}, unresolved: [], summary: "" }, tool: null, required: false, note: "held" } });
    await h.runner.startFind({ ...SPEC }, null);
    await until(() => h.ctxs.length === 1);
    expect(h.runner.current()!.goals).toEqual([]);
    expect(h.ctxs[0]!.deadline - h.runner.current()!.startedAt).toBeLessThanOrEqual(10 * 60_000);
    expect(h.ctxs[0]!.deadline - h.runner.current()!.startedAt).toBeGreaterThan(10 * 60_000 - 1_000);
  });

  it("findToolSpec reads the digging ahead from the view", () => {
    const view = (near: Record<string, number>) => ({ nearbyBlocks: Object.fromEntries(Object.entries(near).map(([k, d]) => [k, { count: 1, nearest: d }])) }) as never;
    expect(findToolSpec({ blocks: SPEC.blocks, action: "point" }, view({}))).toMatchObject({ tunnelBand: [-64, -48] });
    expect(findToolSpec({ blocks: SPEC.blocks, action: "point" }, view({ deepslate_diamond_ore: 23.4 }))).toMatchObject({ digCells: 23 });
    expect(findToolSpec({ blocks: SPEC.blocks, action: "report" }, view({ diamond_ore: 23 }))).toMatchObject({ digCells: 0 });
    const coal = findToolSpec({ blocks: ["coal_ore", "deepslate_coal_ore"], action: "mine" }, view({}));
    expect(coal.tunnelBand).toBeUndefined();
    expect(coal.digCells).toBeUndefined();
  });

  it("explorer dig timeout scales with the expected dig time (bare-handed deepslate is 15 s, the old flat timeout)", () => {
    expect(digTimeoutFor(600)).toBe(15_000);
    expect(digTimeoutFor(15_000)).toBe(32_000);
    expect(digTimeoutFor(60_000)).toBe(45_000);
    expect(digTimeoutFor(Number.NaN)).toBe(15_000);
  });
});
