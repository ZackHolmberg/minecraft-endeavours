import { describe, expect, it } from "vitest";
import type { Column } from "../../build/site.js";
import { ChoreBook } from "../chores.js";
import type { RoleObs } from "../types.js";
import { cellTask, growingRows, meansFor, onPlot, PLOT_SIZES, plotCells, plotReport, ringCells, rowChoices, rowPlan, type CellView, type Crop, type Plot, type PlotReport } from "./layout.js";
import { askFor, freshFarmer, haulOf, selectFarmerChore, type FarmerView } from "./needs.js";
import { chooseSite, HOME_RADIUS, NAMED_RADIUS, type SiteInput } from "./site.js";

const ALL = new Set<Crop>(["wheat", "carrots", "potatoes", "beetroots", "melon", "pumpkin"]);
const PLOT: Plot = { origin: { x: 0, y: 63, z: 0 }, size: 9, well: true };

/** A little world: soil names by "x,z", crops above by "x,z". */
function world(soil: string, over: Record<string, Partial<CellView>> = {}) {
  return (p: { x: number; z: number }): CellView => ({ soil, above: "air", age: null, ...over[`${p.x},${p.z}`] });
}

describe("layout", () => {
  it.each(PLOT_SIZES)("size %i: neighbouring rows differ, and every cell is within 4 of the water", (size) => {
    const plan = rowPlan(size);
    expect(plan).toHaveLength(size);
    plan.forEach((c, i) => i > 0 && expect(c).not.toBe(plan[i - 1]));
    expect(plan[0]).toBe("melon");
    expect(plan.at(-1)).toBe("pumpkin");
    const cells = plotCells({ ...PLOT, size });
    const well = cells.find((c) => c.kind === "well")!.at;
    for (const c of cells) if (c.kind === "crop") expect(Math.max(Math.abs(c.at.x - well.x), Math.abs(c.at.z - well.z))).toBeLessThanOrEqual(4);
    expect(cells.filter((c) => c.kind === "strip")).toHaveLength(size * 2);
    expect(cells.filter((c) => c.kind === "crop")).toHaveLength(size * size - 1);
  });

  it("plants the plan when it has everything", () => {
    expect(rowChoices(9, [], ALL)).toEqual(rowPlan(9));
  });

  it("with only wheat: never two wheat rows side by side", () => {
    const rows = rowChoices(9, [], new Set<Crop>(["wheat"]));
    expect(rows).toEqual([null, "wheat", null, null, "wheat", null, "wheat", null, "wheat"]);
  });

  it("a stand-in is neither ripped out nor replanted once there are seeds for the right crop", () => {
    const growing: Array<Crop | null> = [null, "wheat", null, null, "wheat", null, "wheat", null, null];
    expect(rowChoices(9, growing, new Set<Crop>(["wheat"]))[6]).toBe("wheat"); // nothing better yet
    expect(rowChoices(9, growing, new Set<Crop>(["wheat", "carrots"]))[6]).toBeNull();
    expect(rowChoices(9, growing, new Set<Crop>(["wheat", "carrots"]))[1]).toBe("wheat"); // wheat's own row
    expect(rowChoices(9, growing.map((c, i) => (i === 6 ? null : c)), new Set<Crop>(["wheat", "carrots"]))[6]).toBe("carrots");
    expect(rowChoices(9, growing, new Set<Crop>(["carrots"]))[6]).toBeNull();
  });

  it("the ring runs all the way round, clear of the plot", () => {
    const ring = ringCells(PLOT, 1);
    expect(ring).toHaveLength(2 * (11 + 13) - 4);
    expect(new Set(ring.map((c) => `${c.x},${c.z}`)).size).toBe(ring.length);
    expect(ring.some((c) => onPlot(PLOT, c.x, c.z))).toBe(false);
    expect(ring.every((c) => onPlot(PLOT, c.x, c.z, 1))).toBe(true);
  });
});

describe("cellTask", () => {
  const crop = { kind: "crop" as const, at: { x: 0, y: 63, z: 1 }, row: 1 };
  const strip = { kind: "strip" as const, at: { x: 0, y: 63, z: -1 }, row: -1 };
  const well = { kind: "well" as const, at: { x: 4, y: 63, z: 4 }, row: -1 };
  const m = { hoe: true, water: false, dirt: true, wet: true, rows: rowPlan(9) };
  const op = (c: Parameters<typeof cellTask>[0], v: Partial<CellView>, over = {}) => cellTask(c, { soil: "grass_block", above: "air", age: null, ...v }, { ...m, ...over })?.op ?? null;

  it("clears, levels, tills, plants, harvests: one thing at a time", () => {
    expect(op(crop, { above: "short_grass" })).toBe("clear");
    expect(op(crop, { above: "dirt" })).toBe("dig");
    expect(op(crop, { soil: "air" })).toBe("fill");
    expect(op(crop, {})).toBe("till");
    expect(op(crop, { soil: "farmland" })).toBe("plant");
    expect(op(crop, { soil: "farmland", above: "wheat", age: 6 })).toBeNull();
    expect(op(crop, { soil: "farmland", above: "wheat", age: 7 })).toBe("harvest");
    expect(op(crop, { soil: "farmland", above: "beetroots", age: 3 })).toBe("harvest");
  });
  it("takes fruit, leaves stems, and never tills the strip", () => {
    expect(op(strip, { above: "melon" })).toBe("fruit");
    expect(op(strip, {})).toBeNull();
    expect(op(crop, { soil: "farmland", above: "attached_melon_stem", age: null })).toBeNull();
    expect(op(crop, { soil: "farmland", above: "melon_stem", age: 7 })).toBeNull();
  });
  it("leaves alone what somebody put on the field, and what isn't loaded", () => {
    expect(op(crop, { above: "oak_planks" })).toBeNull();
    expect(op(crop, { above: "chest" })).toBeNull();
    expect(op(crop, { above: null })).toBeNull();
  });
  it("waters the well once it has a bucket, and never plants on it", () => {
    expect(op(well, {})).toBeNull();
    expect(op(well, {}, { water: true })).toBe("water");
    expect(op(well, { soil: "water" }, { water: true })).toBeNull();
  });
  it("dry ground with nothing to plant is not tilled (it would only turn back)", () => {
    expect(op(crop, {}, { wet: false, rows: [] })).toBeNull();
    expect(op(crop, {}, { wet: false })).toBe("till");
  });
});

describe("plotReport", () => {
  it("counts what grows, what is ripe and what is missing", () => {
    const over: Record<string, Partial<CellView>> = { "4,4": { soil: "water" } };
    for (let x = 0; x < 9; x++) over[`${x},1`] = { above: "wheat", age: x < 3 ? 7 : 2 };
    const view = world("farmland", over);
    const r = plotReport(PLOT, view, { carrot: 3, stone_hoe: 1 })!;
    expect(r).toMatchObject({ planted: 9, cells: 80, dry: false, growing: ["wheat"] });
    expect(r.todo.harvest).toBe(3);
    expect(r.todo.plant).toBe(18); // the two carrot rows
    expect(r.missing).toEqual(["melon", "potatoes", "beetroots", "pumpkin"]);
    expect(growingRows(PLOT, view)[1]).toBe("wheat");
    expect(meansFor(PLOT, view, {}).hoe).toBe(false);
  });
  it("says nothing about a field it can't see", () => {
    expect(plotReport(PLOT, () => ({ soil: null, above: null, age: null }), {})).toBeNull();
  });
});

describe("chooseSite", () => {
  const flat = (over: (x: number, z: number) => Column | null = () => null): SiteInput => ({
    column: (x, z) => over(x, z) ?? { kind: "ground", y: 63, name: "grass_block" },
    centre: { x: 0, y: 64, z: 0 }, radius: 24, taken: () => false, homes: [], bucket: false,
  });

  it("open grassland: a full-size field with its own well, close by", () => {
    const r = chooseSite(flat());
    expect(r).toMatchObject({ ok: true, plot: { size: 9, well: true } });
  });
  it("prefers land that existing water already wets", () => {
    const r = chooseSite(flat((x) => (x === 6 ? { kind: "water", y: 63 } : null)));
    expect(r.ok && r.plot.well).toBe(false);
  });
  it("keeps off slopes, trees, sand and anything built", () => {
    expect(chooseSite(flat((x) => ({ kind: "ground", y: 63 + x * 2, name: "grass_block" })))).toEqual({ ok: false, reason: "ground that is too steep" });
    expect(chooseSite(flat(() => ({ kind: "bad", reason: "oak_leaves" })))).toEqual({ ok: false, reason: "trees in the way" });
    expect(chooseSite(flat(() => ({ kind: "ground", y: 63, name: "sand" }))).ok).toBe(false);
    const r = chooseSite({ ...flat(), taken: (x, z) => Math.abs(x) < 8 && Math.abs(z) < 8 });
    expect(r.ok && (r.plot.origin.x >= 8 || r.plot.origin.x + 9 <= -7 || r.plot.origin.z >= 8 || r.plot.origin.z + 9 <= -7)).toBe(true);
  });
  it("prefers land with a home within 35 blocks", () => {
    const r = chooseSite({ ...flat(), homes: [{ x: 50, y: 64, z: 0 }] });
    expect(r.ok && Math.hypot(50 - (r.plot.origin.x + 4.5), r.plot.origin.z + 4.5)).toBeLessThanOrEqual(HOME_RADIUS);
  });
  it("a named spot: right there, smaller if it has to be, or not at all", () => {
    const named = { ...flat(), named: true, radius: NAMED_RADIUS };
    const r = chooseSite(named);
    expect(r).toMatchObject({ ok: true, plot: { origin: { x: -4, z: -4 }, size: 9 } });
    // an island of 6 x 8 blocks
    const island = chooseSite({ ...named, column: (x, z) => (Math.abs(x) <= 2 && z >= -3 && z <= 3 ? { kind: "ground", y: 63, name: "grass_block" } : { kind: "bad", reason: "stone" }) });
    expect(island).toMatchObject({ ok: true, plot: { size: 5 } });
    expect(chooseSite({ ...named, column: () => ({ kind: "ground", y: 63, name: "sand" }) })).toEqual({ ok: false, reason: "sand that can't be farmed" });
  });
});

describe("selectFarmerChore", () => {
  const TOOLS = { stone_axe: 1, stone_pickaxe: 1, stone_hoe: 1, stone_sword: 1 };
  const report = (over: Partial<PlotReport> = {}): PlotReport => ({ todo: { fill: 0, dig: 0, clear: 0, fruit: 0, harvest: 0, till: 0, plant: 0, water: 0 }, growing: ["wheat", "carrots", "potatoes"], missing: [], planted: 80, cells: 80, dry: false, holes: 0, ...over });
  const work = (over: Partial<PlotReport["todo"]>) => ({ todo: { ...report().todo, ...over } });
  const view = (over: Partial<FarmerView> = {}, inv: Record<string, number> = TOOLS, obs: Partial<RoleObs> = {}): FarmerView => ({
    now: 10_000_000,
    obs: { self: { x: 0, y: 64, z: 0 }, health: 20, food: 20, visible: [], online: [], partner: null, inventory: inv, freeSlots: 20, foodHeld: 4, foodOnGround: null, inBed: [], shelter: null, sleeping: false, creative: false, ...obs },
    state: { ...freshFarmer(), plots: [PLOT], lit: true, fenced: true, chests: [] },
    night: false, reports: [report()], home: true, away: 0, lastTendAt: 10_000_000, haul: [], surplus: [], ...over,
  });
  const next = (v: FarmerView, resting: string[] = []) => {
    const book = new ChoreBook();
    for (const k of resting) book.rest(k, v.now, 1000);
    return selectFarmerChore(v, book)?.key ?? null;
  };

  it("starts with tools, then land, with nobody around", () => {
    const start = view({ state: freshFarmer(), reports: [] }, {});
    expect(next(start)).toBe("tools");
    expect(next(start, ["tools"])).toBe("hoe");
    expect(next(view({ state: freshFarmer(), reports: [] }))).toBe("survey");
  });
  it("a named spot comes before its other fields; one that can't be farmed is not replaced by another", () => {
    const at = { x: 50, y: 64, z: 50 };
    expect(next(view({ state: { ...view().state, named: at } }))).toBe("survey");
    expect(next(view({ state: { ...freshFarmer(), named: at, blocked: "sand" }, reports: [] }))).toBeNull();
  });
  it("works the field when there is upkeep, or enough is ripe", () => {
    expect(next(view({ reports: [report(work({ till: 3 }))] }))).toBe("tend");
    expect(next(view({ reports: [report(work({ harvest: 2 }))] }))).not.toBe("tend");
    expect(next(view({ reports: [report(work({ harvest: 9 }))] }))).toBe("tend");
    expect(next(view({ reports: [report(work({ harvest: 2 }))], lastTendAt: 0 }))).toBe("tend");
    expect(next(view({ reports: [null] }))).toBe("home");
  });
  it("house only without a home near the field, then the furniture", () => {
    expect(next(view({ home: true }))).not.toBe("house");
    expect(next(view({ home: null }))).not.toBe("house");
    expect(next(view({ home: false }))).toBe("house");
    const house = { origin: { x: 20, y: 64, z: 0 }, facing: "south" as const, wall: "oak_planks", built: true, furnished: false, bed: false };
    expect(next(view({ state: { ...view().state, house } }))).toBe("furnish");
    expect(next(view({ state: { ...view().state, house: { ...house, furnished: true } } }))).toBe("bed");
  });
  it("goes looking for crops it lacks, by day, and only then asks", () => {
    const v = view({ reports: [report({ missing: ["beetroots", "melon"] })] }, TOOLS, { online: ["Alex"] });
    expect(next(v)).toBe("forage");
    expect(next({ ...v, night: true })).toBe("night");
    const book = new ChoreBook();
    expect(askFor(v, book)).toEqual([]);
    book.rest("forage", v.now, 1000);
    expect(askFor(v, book)).toEqual(["beetroot_seeds", "melon_seeds"]);
    expect(askFor({ ...v, obs: { ...v.obs, online: [] } }, book)).toEqual([]);
  });
  it("puts the harvest away but keeps seed", () => {
    expect(haulOf({ wheat: 40, wheat_seeds: 40, carrot: 20, stone_hoe: 1 })).toEqual([{ item: "wheat_seeds", count: 8 }, { item: "wheat", count: 40 }]);
    expect(next(view({ haul: [{ item: "wheat", count: 60 }] }))).toBe("store");
    expect(next(view({ haul: [{ item: "wheat", count: 15 }] }))).toBe("store"); // rather than lay out another field
    expect(next(view({ haul: [{ item: "wheat", count: 5 }] }))).toBe("survey-next");
  });
  it("another field once this one is full and settled", () => {
    expect(next(view())).toBe("survey-next");
    expect(next(view({ state: { ...view().state, plots: [PLOT, PLOT, PLOT] }, reports: [report(), report(), report()] }))).toBe("wander");
  });
  it("hurt: rests, but still takes what is tossed to it", () => {
    expect(next(view({ reports: [report(work({ till: 3 }))] }, TOOLS, { health: 5 }))).toBeNull();
    expect(next(view({}, TOOLS, { health: 5, seedsOnGround: { x: 1, y: 64, z: 1 } }))).toBe("pickup");
  });
});
