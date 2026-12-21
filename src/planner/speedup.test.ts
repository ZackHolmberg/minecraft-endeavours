import { describe, expect, it } from "vitest";
import { plan, planFindTools } from "./plan.js";
import { getRecipeBook } from "./recipes.js";
import { digSeconds, planSeconds, tunnelCells } from "./speedup.js";
import type { Goal, Plan, WorldView } from "./types.js";

function mkView(o: Partial<WorldView> & { near?: Record<string, number> } = {}): WorldView {
  const { near, ...rest } = o;
  const nearbyBlocks = Object.fromEntries(Object.entries(near ?? { oak_log: 5, stone: 8 }).map(([k, d]) => [k, { count: 10, nearest: d }]));
  return {
    inventory: {},
    gameMode: "survival",
    nearbyBlocks,
    stations: { crafting_table: false, furnace: false },
    containers: [],
    position: { x: 0, y: 64, z: 0 },
    dimension: "overworld",
    ...rest,
  };
}
const g = (item: string, count = 1): Goal => ({ item, count });
const crafts = (p: Plan): string[] => p.steps.flatMap((s) => (s.op === "craft" ? [s.item] : []));
const DIAMOND = ["diamond_ore", "deepslate_diamond_ore"];
const IRON = ["iron_ore", "deepslate_iron_ore"];

describe("dig-time cost model", () => {
  const book = getRecipeBook();
  it("matches vanilla dig times (hand / wrong tool / right tool)", () => {
    expect(digSeconds(book, "stone", null)).toBe(7.5);
    expect(digSeconds(book, "stone", "wooden_pickaxe")).toBe(1.15);
    expect(digSeconds(book, "stone", "stone_pickaxe")).toBe(0.6);
    expect(digSeconds(book, "deepslate", null)).toBe(15);
    expect(digSeconds(book, "oak_log", null)).toBe(3);
    expect(digSeconds(book, "oak_log", "wooden_axe")).toBe(1.5);
    expect(digSeconds(book, "oak_log", "stone_axe")).toBe(0.75);
    expect(digSeconds(book, "oak_log", "wooden_pickaxe")).toBe(3); // wrong kind = hand speed
    expect(digSeconds(book, "sand", "wooden_shovel")).toBeLessThan(digSeconds(book, "sand", null));
    expect(digSeconds(book, "iron_ore", "wooden_pickaxe")).toBe(7.5); // faster than the hand, but drops nothing
  });

  it("tunnelCells: a staircase to the band's middle, stone above Y 0 and deepslate below; none when already there", () => {
    expect(tunnelCells(64, [48, 112])).toEqual({ stone: 0, deepslate: 0 });
    const iron = tunnelCells(64, [-16, 48]);
    expect(iron.deepslate).toBe(0);
    expect(iron.stone).toBeGreaterThan(100);
    const diamond = tunnelCells(64, [-64, -48]);
    expect(diamond.deepslate).toBeGreaterThan(100);
    expect(diamond.stone).toBeGreaterThan(100);
  });

  it("planSeconds prices each gather with the tool held at that point", () => {
    const view = mkView();
    const hand = planSeconds(book, view, [{ op: "gather", item: "oak_log", count: 10, blocks: ["oak_log"], tool: null }]);
    const axed = planSeconds(book, { ...view, inventory: { wooden_axe: 1 } }, [{ op: "gather", item: "oak_log", count: 10, blocks: ["oak_log"], tool: null }]);
    expect(hand - axed).toBeCloseTo(15, 5); // 10 logs x 1.5 s saved
  });
});

describe("speed-up tools before a pile of work (generalised from the axe rule)", () => {
  it("64 cobblestone from nothing: upgrades to a stone pickaxe first; 10 cobblestone stays on the wooden one", () => {
    expect(crafts(plan([g("cobblestone", 64)], mkView()))).toContain("stone_pickaxe");
    const small = plan([g("cobblestone", 10)], mkView());
    expect(crafts(small)).toContain("wooden_pickaxe"); // the requirement
    expect(crafts(small)).not.toContain("stone_pickaxe");
  });

  it("a big sand gather gets a shovel, a small one doesn't", () => {
    expect(crafts(plan([g("sand", 64)], mkView({ near: { sand: 3, oak_log: 5 } })))).toContain("wooden_shovel");
    expect(crafts(plan([g("sand", 10)], mkView({ near: { sand: 3, oak_log: 5 } })))).toEqual([]);
  });

  it("never buys a speed-up with another kind of tool: 20 logs with stone in view is a wooden axe, not pickaxe + stone axe", () => {
    const c = crafts(plan([g("oak_log", 20)], mkView()));
    expect(c).toContain("wooden_axe");
    expect(c).not.toContain("wooden_pickaxe");
    expect(c).not.toContain("stone_axe");
  });

  it("speedups: false (a re-plan after a failed step) keeps the required tool and drops the optional one", () => {
    expect(crafts(plan([g("cobblestone", 64)], mkView()))).toContain("stone_pickaxe");
    const p = crafts(plan([g("cobblestone", 64)], mkView(), { speedups: false }));
    expect(p).toContain("wooden_pickaxe");
    expect(p).not.toContain("stone_pickaxe");
  });

  it("never searches for a speed-up: with no logs in view the 64 cobblestone keep the (required) wooden pickaxe only", () => {
    const p = plan([g("cobblestone", 64)], mkView({ near: { stone: 8 } }));
    expect(p.unresolved).toEqual([]);
    expect(crafts(p)).not.toContain("stone_pickaxe");
  });

  it("prices the staircase of an underground search, except for bounded (leashed, no-explore) plans", () => {
    const view = mkView({ inventory: { wooden_pickaxe: 1 }, position: { x: 0, y: 120, z: 0 } });
    expect(crafts(plan([g("coal", 2)], view))).toContain("stone_pickaxe");
    expect(crafts(plan([g("coal", 2)], view, { bounded: true }))).not.toContain("stone_pickaxe");
  });
});

describe("planFindTools: requirement vs speed-up before a find", () => {
  it("speed-up: a deep search from an empty bag makes a stone pickaxe first (not required)", () => {
    const r = planFindTools(mkView(), { blocks: DIAMOND, action: "point", tunnelBand: [-64, -48] });
    expect(r).toMatchObject({ tool: "stone_pickaxe", required: false });
    expect(r.refusal).toBeUndefined();
    expect(crafts(r.plan)).toEqual(expect.arrayContaining(["wooden_pickaxe", "stone_pickaxe"]));
  });

  it("speed-up falls back to a wooden pickaxe when the stone for a stone one isn't in view (never searches for it)", () => {
    expect(planFindTools(mkView({ near: { oak_log: 5 } }), { blocks: DIAMOND, action: "point", tunnelBand: [-64, -48] }).tool).toBe("wooden_pickaxe");
  });

  it("upgrades a held wooden pickaxe for a long staircase; nothing when a stone one is held or there is little to dig", () => {
    expect(planFindTools(mkView({ inventory: { wooden_pickaxe: 1 } }), { blocks: DIAMOND, action: "point", tunnelBand: [-64, -48] }).tool).toBe("stone_pickaxe");
    expect(planFindTools(mkView({ inventory: { stone_pickaxe: 1 } }), { blocks: DIAMOND, action: "point", tunnelBand: [-64, -48] }).plan.steps).toEqual([]);
    expect(planFindTools(mkView(), { blocks: IRON, action: "point", digCells: 6 }).plan.steps).toEqual([]);
    expect(planFindTools(mkView(), { blocks: IRON, action: "report", digCells: 0 }).plan.steps).toEqual([]);
  });

  it("requirement: mine iron needs a stone pickaxe, mine diamond an iron one, mine coal a wooden one", () => {
    expect(planFindTools(mkView(), { blocks: IRON, action: "mine", tunnelBand: [-16, 48] })).toMatchObject({ tool: "stone_pickaxe", required: true });
    const d = planFindTools(mkView(), { blocks: DIAMOND, action: "mine", tunnelBand: [-64, -48] });
    expect(d).toMatchObject({ tool: "iron_pickaxe", required: true });
    expect(crafts(d.plan)).toContain("iron_pickaxe");
    expect(planFindTools(mkView(), { blocks: ["coal_ore", "deepslate_coal_ore"], action: "mine" })).toMatchObject({ tool: "wooden_pickaxe", required: true });
  });

  it("requirement already met by the bag: no requirement, only the speed-up check", () => {
    const r = planFindTools(mkView({ inventory: { iron_pickaxe: 1 } }), { blocks: DIAMOND, action: "mine", tunnelBand: [-64, -48] });
    expect(r.required).toBe(false);
    expect(r.plan.steps).toEqual([]);
  });

  it("a required tool that can't be had is a refusal (the find must not search for 10 minutes and then fail)", () => {
    const r = planFindTools(mkView({ dimension: "the_end", near: {} }), { blocks: IRON, action: "mine", tunnelBand: [-16, 48] });
    expect(r).toMatchObject({ tool: "stone_pickaxe", required: true });
    expect(r.refusal).toMatch(/not_obtainable/);
  });

  it("creative needs nothing", () => {
    expect(planFindTools(mkView({ gameMode: "creative" }), { blocks: DIAMOND, action: "mine", tunnelBand: [-64, -48] }).plan.steps).toEqual([]);
  });
});

describe("wheat seeds come from grass (minecraft-data lists no drops for it)", () => {
  it("short grass is a seed source, first in line", () => {
    expect(getRecipeBook().blocksYielding("wheat_seeds").map((s) => s.block)).toEqual(["short_grass", "tall_grass", "fern", "large_fern"]);
    const p = plan([g("wheat_seeds", 9)], mkView({ near: { short_grass: 3 } }));
    expect(p.unresolved).toEqual([]);
    expect(p.steps[0]).toMatchObject({ op: "gather", item: "wheat_seeds", count: 9 });
    expect((p.steps[0] as { blocks: string[] }).blocks).toContain("short_grass");
  });
});
