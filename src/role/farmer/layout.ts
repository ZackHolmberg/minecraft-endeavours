/**
 * The farm plot (pure): which crop goes in which row, and what a cell needs next.
 *
 * Rules behind it (minecraft.wiki, Tutorial:Crop farming): one water block wets the 9x9 around it; crops grow fastest on
 * wet farmland with farmland all round, and at half speed when the same crop is diagonal or on both axes. So: rows of one
 * crop, neighbouring rows always different, which also makes for a varied farm. Melons and pumpkins grow their fruit on
 * free ground beside the stem: they get the two outer rows, each with a free strip next to it.
 *
 *   strip  . . . . . . . . .      z = -1
 *   row 0  melon
 *   row 1  wheat
 *   row 2  carrots
 *   row 3  potatoes
 *   row 4  wheat   ~  wheat       water in the middle
 *   row 5  beetroots
 *   row 6  carrots
 *   row 7  potatoes
 *   row 8  pumpkin
 *   strip  . . . . . . . . .      z = 9
 */
import { isAir, isGroundBlock, isReplaceable, isWaterName } from "../../build/site.js";
import type { P3 } from "../types.js";

export const CROPS = ["wheat", "carrots", "potatoes", "beetroots", "melon", "pumpkin"] as const;
export type Crop = (typeof CROPS)[number];

/** What to plant for each crop, and how it looks in the world. */
export const CROP_INFO: Readonly<Record<Crop, { seed: string; blocks: readonly string[]; ripeAge: number | null; yields: string }>> = {
  wheat: { seed: "wheat_seeds", blocks: ["wheat"], ripeAge: 7, yields: "wheat" },
  carrots: { seed: "carrot", blocks: ["carrots"], ripeAge: 7, yields: "carrot" },
  potatoes: { seed: "potato", blocks: ["potatoes"], ripeAge: 7, yields: "potato" },
  beetroots: { seed: "beetroot_seeds", blocks: ["beetroots"], ripeAge: 3, yields: "beetroot" },
  // stems are never harvested: the fruit is
  melon: { seed: "melon_seeds", blocks: ["melon_stem", "attached_melon_stem"], ripeAge: null, yields: "melon_slice" },
  pumpkin: { seed: "pumpkin_seeds", blocks: ["pumpkin_stem", "attached_pumpkin_stem"], ripeAge: null, yields: "pumpkin" },
};
export const SEEDS: readonly string[] = CROPS.map((c) => CROP_INFO[c].seed);
const FRUIT = new Set(["melon", "pumpkin"]);

export const cropOfBlock = (name: string | null): Crop | null => (name === null ? null : CROPS.find((c) => CROP_INFO[c].blocks.includes(name)) ?? null);

export const PLOT_SIZES = [9, 7, 5] as const;
export type PlotSize = (typeof PLOT_SIZES)[number];

export interface Plot {
  /** Corner of the crop square with the lowest x and z; y is the soil. */
  origin: P3;
  size: PlotSize;
  /** The middle cell is the bot's own water; false: existing water close by wets the field. */
  well: boolean;
}

const INNER: Readonly<Record<PlotSize, readonly Crop[]>> = {
  9: ["wheat", "carrots", "potatoes", "wheat", "beetroots", "carrots", "potatoes"],
  7: ["wheat", "carrots", "beetroots", "potatoes", "wheat"],
  5: ["carrots", "wheat", "potatoes"],
};
/** The crop meant for each row, from the lowest z up. */
export const rowPlan = (size: PlotSize): Crop[] => ["melon", ...INNER[size], "pumpkin"];

export interface PlotCell {
  kind: "crop" | "strip" | "well";
  /** Soil position. */
  at: P3;
  /** Row index for crop cells, -1 otherwise. */
  row: number;
}

/** Every cell of the plot, row by row and back and forth, the way it is walked. */
export function plotCells(p: Plot): PlotCell[] {
  const out: PlotCell[] = [];
  const mid = Math.floor(p.size / 2);
  for (let z = -1; z <= p.size; z++) {
    for (let i = 0; i < p.size; i++) {
      const x = (z & 1) === 0 ? i : p.size - 1 - i;
      const at = { x: p.origin.x + x, y: p.origin.y, z: p.origin.z + z };
      const strip = z < 0 || z >= p.size;
      const well = p.well && x === mid && z === mid;
      out.push({ kind: well ? "well" : strip ? "strip" : "crop", at, row: strip || well ? -1 : z });
    }
  }
  return out;
}

export const plotCentre = (p: Plot): P3 => ({ x: p.origin.x + p.size / 2, y: p.origin.y + 1, z: p.origin.z + p.size / 2 });

/** Is (x, z) on the plot, its strips, or within `margin` of them? */
export const onPlot = (p: Plot, x: number, z: number, margin = 0): boolean =>
  x >= p.origin.x - margin && x < p.origin.x + p.size + margin && z >= p.origin.z - 1 - margin && z <= p.origin.z + p.size + margin;

/** The ring of cells `out` blocks outside the plot and its strips, corner first, in order. */
export function ringCells(p: Plot, out: number): Array<{ x: number; z: number }> {
  const x0 = p.origin.x - out;
  const x1 = p.origin.x + p.size - 1 + out;
  const z0 = p.origin.z - 1 - out;
  const z1 = p.origin.z + p.size + out;
  const cells: Array<{ x: number; z: number }> = [];
  for (let x = x0; x < x1; x++) cells.push({ x, z: z0 });
  for (let z = z0; z < z1; z++) cells.push({ x: x1, z });
  for (let x = x1; x > x0; x--) cells.push({ x, z: z1 });
  for (let z = z1; z > z0; z--) cells.push({ x: x0, z });
  return cells;
}

/**
 * What to plant in each row now. `growing`: what stands in the row already; `have`: crops there are seeds for. A row whose
 * crop can't be had yet gets wheat, but never next to another wheat row: bare wet farmland still helps its neighbours grow.
 */
export function rowChoices(size: PlotSize, growing: ReadonlyArray<Crop | null>, have: ReadonlySet<Crop>): Array<Crop | null> {
  const plan = rowPlan(size);
  const out: Array<Crop | null> = [];
  for (let r = 0; r < plan.length; r++) {
    const now = growing[r] ?? null;
    // one crop per row. A stand-in is never ripped out, but once there are seeds for the right crop it isn't replanted
    // either: the row empties as it ripens, and then gets what was meant for it
    if (now) out.push(have.has(now) && (now === plan[r] || !have.has(plan[r]!)) ? now : null);
    else if (have.has(plan[r]!)) out.push(plan[r]!);
    else {
      const next = [r - 1, r + 1].some((n) => plan[n] === "wheat" || growing[n] === "wheat" || out[n] === "wheat");
      out.push(!next && have.has("wheat") ? "wheat" : null);
    }
  }
  return out;
}

export type CellOp = "fill" | "dig" | "clear" | "fruit" | "harvest" | "till" | "plant" | "water";
export interface CellTask {
  op: CellOp;
  /** The block to act on: the soil for fill/till/plant/water, the one above for the rest. */
  at: P3;
  crop?: Crop;
}

export interface CellView {
  soil: string | null;
  above: string | null;
  /** `age` of the crop above, when there is one. */
  age: number | null;
}

export interface TendMeans {
  hoe: boolean;
  /** A full bucket in the bag. */
  water: boolean;
  dirt: boolean;
  /** Is the field watered? Dry farmland with nothing on it turns back into dirt, so it is only tilled to be planted. */
  wet: boolean;
  /** Per row, from {@link rowChoices}. */
  rows: ReadonlyArray<Crop | null>;
}

const TILLABLE = /^(grass_block|dirt|dirt_path|coarse_dirt)$/;

/** The next thing this cell needs, or null. */
export function cellTask(c: PlotCell, w: CellView, m: TendMeans): CellTask | null {
  const { soil, above } = w;
  if (soil === null || above === null) return null;
  const up = { x: c.at.x, y: c.at.y + 1, z: c.at.z };
  if (FRUIT.has(above)) return { op: "fruit", at: up };
  const crop = cropOfBlock(above);
  if (crop) return CROP_INFO[crop].ripeAge !== null && w.age !== null && w.age >= CROP_INFO[crop].ripeAge ? { op: "harvest", at: up, crop } : null;
  if (!isAir(above)) {
    if (isReplaceable(above)) return { op: "clear", at: up };
    return isGroundBlock(above) ? { op: "dig", at: up } : null; // something somebody put there stays
  }
  if (isWaterName(soil)) return null;
  if (c.kind === "well") return m.water ? { op: "water", at: c.at } : null;
  if (isReplaceable(soil)) return m.dirt ? { op: "fill", at: c.at } : null;
  if (c.kind === "strip") return null;
  const want = m.rows[c.row] ?? null;
  if (soil === "farmland") return want ? { op: "plant", at: c.at, crop: want } : null;
  return TILLABLE.test(soil) && m.hoe && (want || m.wet) ? { op: "till", at: c.at } : null;
}

export interface PlotReport {
  /** Work there is to do right now, by kind. */
  todo: Record<CellOp, number>;
  growing: Crop[];
  /** Crops of the plan with neither a plant nor a seed. */
  missing: Crop[];
  /** Crop cells with something growing / in all. */
  planted: number;
  cells: number;
  /** The well is still dry. */
  dry: boolean;
  /** Cells with no ground in them. */
  holes: number;
}

export type ViewCell = (soil: P3) => CellView;

/** The first crop found in each row. */
export function growingRows(p: Plot, view: ViewCell): Array<Crop | null> {
  const rows: Array<Crop | null> = Array.from({ length: p.size }, () => null);
  for (const c of plotCells(p)) if (c.kind === "crop") rows[c.row] ??= cropOfBlock(view(c.at).above);
  return rows;
}

export const seedsHeld = (inv: Readonly<Record<string, number>>): Set<Crop> => new Set(CROPS.filter((c) => (inv[CROP_INFO[c].seed] ?? 0) > 0));
const HOE = /_hoe$/;

/** Dry until the well is filled. */
export function isWet(p: Plot, view: ViewCell): boolean {
  if (!p.well) return true;
  const mid = Math.floor(p.size / 2);
  return isWaterName(view({ x: p.origin.x + mid, y: p.origin.y, z: p.origin.z + mid }).soil ?? "");
}

export function meansFor(p: Plot, view: ViewCell, inv: Readonly<Record<string, number>>): TendMeans {
  return {
    hoe: Object.keys(inv).some((i) => HOE.test(i) && inv[i]! > 0),
    water: (inv["water_bucket"] ?? 0) > 0,
    dirt: (inv["dirt"] ?? 0) > 0,
    wet: isWet(p, view),
    rows: rowChoices(p.size, growingRows(p, view), seedsHeld(inv)),
  };
}

/** Null when part of the plot isn't loaded. */
export function plotReport(p: Plot, view: ViewCell, inv: Readonly<Record<string, number>>): PlotReport | null {
  const todo: Record<CellOp, number> = { fill: 0, dig: 0, clear: 0, fruit: 0, harvest: 0, till: 0, plant: 0, water: 0 };
  const m = meansFor(p, view, inv);
  const seen = new Set<Crop>();
  let planted = 0;
  let cells = 0;
  let holes = 0;
  for (const c of plotCells(p)) {
    const w = view(c.at);
    if (w.soil === null || w.above === null) return null;
    if (c.kind === "crop" && !isWaterName(w.soil)) cells++;
    if (c.kind !== "well" && isReplaceable(w.soil)) holes++;
    const crop = cropOfBlock(w.above);
    if (crop && c.kind === "crop") {
      planted++;
      seen.add(crop);
    }
    const t = cellTask(c, w, m);
    if (t) todo[t.op]++;
  }
  const have = seedsHeld(inv);
  const plan = [...new Set(rowPlan(p.size))];
  return { todo, growing: [...seen], missing: plan.filter((c) => !seen.has(c) && !have.has(c)), planted, cells, dry: !m.wet, holes };
}
