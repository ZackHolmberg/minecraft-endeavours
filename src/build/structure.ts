/**
 * Large composable buildings (pure): a `StructureDesign` (main body, wings, corner towers, roof style, entrance/porch,
 * windows, lights, materials) compiled into blueprint placements. Haiku only picks the parts and materials; every
 * block position is computed here. Design note: v2/reports/structure-build.md, decision D24.
 *
 * Model: every part is a rectangular MASS with a number of storeys. A storey is FLOOR_H = 4 rows: a floor slab
 * (y = 4k) and three wall rows (4k+1..4k+3); a mass with F storeys has its ceiling slab at y = 4F. At each storey
 * the occupied footprint is the UNION of the masses tall enough, and only cells on the union's boundary are walls,
 * so wings and towers open into the body (one connected interior, no doubled walls). Roofs sit on each mass's
 * ceiling; roof cells inside a taller mass are dropped.
 *
 * Canonical frame as in blueprints.ts: the entrance faces +z (south); `orient` rotates to the site's facing.
 * Wing "left"/"right" are as seen by someone standing in front of the entrance looking at it (left = -x).
 *
 * Survival (`survival: true`, fixed when the design is normalised): the bot cannot fly, so every block must be within
 * reach (4) of a cell it can walk to: roofs are at most 2 rows high (placed from the top floor through the ceiling),
 * towers stay at the body's height, and storeys are joined by interior full-block staircases (always present, so
 * players can walk the building too).
 */
import type { BlockPlacement, Blueprint, Cell, Facing } from "./types.js";

export const FLOOR_H = 4;
export const STRUCTURE_LIMITS = {
  width: [7, 31],
  depth: [7, 31],
  floors: [1, 3],
  wingWidth: [5, 21],
  wingDepth: [5, 21],
  wings: 3,
  towerSize: [3, 7],
  towerSizeSurvival: [3, 5],
  towerExtra: [0, 2],
  windowSpacing: [2, 6],
  /** Whole bounding box (wings, towers, porch, roof overhang included). */
  maxSpan: 48,
  maxHeight: 40,
  maxBlocksCreative: 4000,
  maxBlocksSurvival: 2000,
  /** Survival roof rows reachable from the top floor (eye ~1.6 above the floor, reach 4). */
  survivalRoofRise: 2,
} as const;

export type RoofStyle = "flat" | "gable" | "hip";
export type WingSide = "left" | "right" | "back";
export type TowerCorners = "all" | "front" | "back";

export interface StructureMaterials {
  wall: string;
  trim: string;
  floor: string;
  roof: string;
  window: string;
  door: string;
  pillar: string;
  foundation: string;
}

export interface StructureDesign {
  width: number;
  depth: number;
  floors: number;
  roof: RoofStyle;
  /** Max roof rows (0 = as steep as a 1:1 stepped roof). Survival: 2. */
  roofMaxRise: number;
  wings: Array<{ side: WingSide; width: number; depth: number; floors: number }>;
  towers: { corners: TowerCorners; size: number; extraFloors: number; roof: "flat" | "pyramid" } | null;
  entrance: { doors: 1 | 2; porch: boolean; columns: boolean };
  windows: { spacing: number; tall: boolean };
  lights: boolean;
  materials: StructureMaterials;
  survival: boolean;
}

export type NormalizeResult = { ok: true; design: StructureDesign; notes: string[] } | { ok: false; reason: string };

const clampInt = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt;
};
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim().toLowerCase().replace(/\s+/g, "_").replace(/^minecraft:/, "") : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** "birch_planks" → "birch_door"; the first planks among the candidates wins, else oak. */
export function structureDoorFor(...candidates: Array<string | undefined>): string {
  for (const c of candidates) {
    const m = c ? /^([a-z_]+?)_planks$/.exec(c) : null;
    if (m) return `${m[1]}_door`;
  }
  return "oak_door";
}

/**
 * Validate / clamp a raw design (from the model) into a complete one. Lenient on shape (missing parts get defaults,
 * out-of-range numbers are clamped and reported in `notes`), strict only where a guess would build the wrong thing.
 * Idempotent: normalising a normalised design returns it unchanged (the job stores the normalised one).
 */
export function normalizeDesign(raw: unknown, opts: { survival?: boolean; defaultWall?: string } = {}): NormalizeResult {
  const r = obj(raw);
  if (!r) return { ok: false, reason: "design must be an object like {width, depth, floors, roof, materials: {wall}}" };
  const notes: string[] = [];
  const L = STRUCTURE_LIMITS;
  const survival = typeof r.survival === "boolean" ? r.survival : opts.survival === true;
  const clampNote = (label: string, v: unknown, lo: number, hi: number, dflt: number): number => {
    const n = clampInt(v, lo, hi, dflt);
    if (typeof v === "number" && Number.isFinite(v) && Math.round(v) !== n) notes.push(`${label} ${v} → ${n} (allowed ${lo}-${hi})`);
    return n;
  };

  const floors = clampNote("floors", r.floors, L.floors[0], L.floors[1], 1);
  // three storeys need two staircases side by side along the back wall
  const minWidth = floors >= 3 ? 9 : L.width[0];
  const width = clampNote("width", r.width, minWidth, L.width[1], 11);
  const depth = clampNote("depth", r.depth, L.depth[0], L.depth[1], 9);

  const roofRaw = str(r.roof) ?? (obj(r.roof) ? str(obj(r.roof)!.style) : undefined);
  let roof: RoofStyle = roofRaw === "flat" || roofRaw === "hip" || roofRaw === "gable" ? roofRaw : roofRaw === "pyramid" ? "hip" : "gable";
  if (roofRaw && roofRaw !== roof && roofRaw !== "pyramid") notes.push(`roof "${roofRaw}" → ${roof} (flat | gable | hip)`);
  if (survival && roof === "gable") {
    // A gable's upper row runs out over its end walls, where nothing walkable is under it (reach 4.0 vs 4.01 from the
    // top floor). A hip pulls its upper row in on all four sides, so every cell has a floor cell beneath it.
    roof = "hip";
    if (roofRaw === "gable") notes.push("gable roof built hipped in survival (I can't reach the gable ends without flying)");
  }
  const roofMaxRise = survival ? L.survivalRoofRise : clampInt(r.roofMaxRise, 0, 20, 0);

  const wings: StructureDesign["wings"] = [];
  const seenSides = new Set<string>();
  for (const w of Array.isArray(r.wings) ? r.wings : []) {
    const wo = obj(w);
    const side = wo ? str(wo.side) : undefined;
    if (!wo || (side !== "left" && side !== "right" && side !== "back")) {
      notes.push(`ignored a wing without side left | right | back`);
      continue;
    }
    if (seenSides.has(side)) {
      notes.push(`ignored a second ${side} wing`);
      continue;
    }
    if (wings.length >= L.wings) break;
    seenSides.add(side);
    const alongBody = side === "back" ? width : depth; // the wing's edge that touches the body can't be longer than that body side
    const ww = clampNote(`${side} wing width`, wo.width, L.wingWidth[0], L.wingWidth[1], side === "back" ? Math.min(9, width) : 7);
    const wd = clampNote(`${side} wing depth`, wo.depth, L.wingDepth[0], L.wingDepth[1], side === "back" ? 7 : Math.min(9, depth));
    const touching = side === "back" ? Math.min(ww, alongBody) : Math.min(wd, alongBody);
    wings.push({
      side,
      width: side === "back" ? touching : ww,
      depth: side === "back" ? wd : touching,
      floors: clampNote(`${side} wing floors`, wo.floors, 1, floors, floors),
    });
  }

  let towers: StructureDesign["towers"] = null;
  const tRaw = r.towers === true ? {} : typeof r.towers === "string" ? { corners: r.towers } : obj(r.towers);
  if (tRaw && str(tRaw.corners) !== "none") {
    const corners = str(tRaw.corners);
    const sizeHi = survival ? L.towerSizeSurvival[1] : L.towerSize[1];
    let extra = clampNote("tower extraFloors", tRaw.extraFloors, L.towerExtra[0], L.towerExtra[1], 1);
    if (survival && extra > 0) {
      notes.push("towers stay at the roof line in survival (no flying to reach higher)");
      extra = 0;
    }
    towers = {
      corners: corners === "front" || corners === "back" ? corners : "all",
      size: clampNote("tower size", tRaw.size, L.towerSize[0], sizeHi, Math.min(5, sizeHi)),
      extraFloors: extra,
      roof: str(tRaw.roof) === "flat" ? "flat" : "pyramid",
    };
  }

  const e = obj(r.entrance) ?? {};
  const entrance = {
    doors: (clampInt(e.doors, 1, 2, width >= 9 ? 2 : 1) === 2 ? 2 : 1) as 1 | 2,
    porch: e.porch === true || r.porch === true,
    columns: e.columns === false ? false : true,
  };

  const wnd = obj(r.windows) ?? {};
  const windows = {
    spacing: clampNote("window spacing", wnd.spacing, L.windowSpacing[0], L.windowSpacing[1], 3),
    tall: wnd.tall === true,
  };

  const m = obj(r.materials) ?? {};
  const wall = str(m.wall) ?? str(r.wall) ?? opts.defaultWall ?? "oak_planks";
  const trim = str(m.trim) ?? wall;
  const floor = str(m.floor) ?? (/_planks$/.test(wall) ? wall : trim);
  const roofBlock = str(m.roof) ?? trim;
  const materials: StructureMaterials = {
    wall,
    trim,
    floor,
    roof: roofBlock,
    window: str(m.window) ?? "glass",
    door: str(m.door) ?? structureDoorFor(wall, trim, roofBlock, floor),
    pillar: str(m.pillar) ?? trim,
    foundation: str(m.foundation) ?? (survival ? "cobblestone" : "stone_bricks"),
  };
  if (!/_door$/.test(materials.door) || materials.door === "iron_door") return { ok: false, reason: `door "${materials.door}" must be a wooden *_door` };
  if (!/glass/.test(materials.window)) return { ok: false, reason: `window "${materials.window}" must be glass, glass_pane or a stained glass` };

  const design: StructureDesign = {
    width,
    depth,
    floors,
    roof,
    roofMaxRise,
    wings,
    towers,
    entrance,
    windows,
    lights: r.lights === false ? false : true,
    materials,
    survival,
  };
  return { ok: true, design, notes };
}

// ── compile ────────────────────────────────────────────────────────────────

interface Mass {
  kind: "body" | "wing" | "tower";
  x0: number;
  z0: number;
  w: number;
  d: number;
  floors: number;
  roof: RoofStyle | "pyramid";
}
const inMass = (m: Mass, x: number, z: number): boolean => x >= m.x0 && x < m.x0 + m.w && z >= m.z0 && z < m.z0 + m.d;

export interface CompiledStructure {
  /** Canonical (unrotated) placements, footprint min corner at (0, 0). */
  placements: BlockPlacement[];
  clear: Cell[];
  sx: number;
  sz: number;
  height: number;
  /** Placed blocks (door upper halves excluded). */
  blocks: number;
  summary: string;
}

/** Lay out the masses and the porch rectangle in a local frame (may be negative; shifted later). */
function layout(d: StructureDesign): { masses: Mass[]; porch: { x0: number; z0: number; w: number; d: number } | null; doorXs: number[]; notes: string[] } {
  const notes: string[] = [];
  const W = d.width;
  const D = d.depth;
  const body: Mass = { kind: "body", x0: 0, z0: 0, w: W, d: D, floors: d.floors, roof: d.roof };
  const masses: Mass[] = [body];
  for (const wg of d.wings) {
    const roof: RoofStyle = d.roof;
    if (wg.side === "left") masses.push({ kind: "wing", x0: -wg.width, z0: Math.floor((D - wg.depth) / 2), w: wg.width, d: wg.depth, floors: wg.floors, roof });
    else if (wg.side === "right") masses.push({ kind: "wing", x0: W, z0: Math.floor((D - wg.depth) / 2), w: wg.width, d: wg.depth, floors: wg.floors, roof });
    else masses.push({ kind: "wing", x0: Math.floor((W - wg.width) / 2), z0: -wg.depth, w: wg.width, d: wg.depth, floors: wg.floors, roof });
  }
  if (d.towers) {
    const t = d.towers;
    const half = Math.floor(t.size / 2);
    const corners: Array<[number, number]> = [];
    if (t.corners !== "back") corners.push([0, D - 1], [W - 1, D - 1]);
    if (t.corners !== "front") corners.push([0, 0], [W - 1, 0]);
    for (const [cx, cz] of corners) {
      masses.push({ kind: "tower", x0: cx - half, z0: cz - half, w: t.size, d: t.size, floors: d.floors + t.extraFloors, roof: t.roof === "flat" ? "flat" : "pyramid" });
    }
  }
  const mid = Math.floor(W / 2);
  const doorXs = d.entrance.doors === 2 ? [mid - 1, mid] : [mid];
  let porch: { x0: number; z0: number; w: number; d: number } | null = null;
  if (d.entrance.porch) {
    // keep clear of front towers (they stick out half their size past the corner)
    const towerBite = d.towers && d.towers.corners !== "back" ? Math.ceil(d.towers.size / 2) + 1 : 0;
    const maxW = W - 2 * Math.max(1, towerBite);
    let pw = Math.min(maxW, d.entrance.doors === 2 ? 8 : 5);
    if ((W - pw) % 2 !== 0) pw -= 1; // centred on the body
    if (pw >= 4) porch = { x0: (W - pw) / 2, z0: D, w: pw, d: 3 };
    else notes.push("no room for a porch between the front towers");
  }
  return { masses, porch, doorXs, notes };
}

/** One placement per cell; earlier roles win unless `force`. */
class CellMap {
  private readonly m = new Map<string, BlockPlacement>();
  set(p: BlockPlacement, force = false): void {
    const k = `${p.x},${p.y},${p.z}`;
    if (!force && this.m.has(k)) return;
    this.m.set(k, p);
  }
  get(x: number, y: number, z: number): BlockPlacement | undefined {
    return this.m.get(`${x},${y},${z}`);
  }
  delete(x: number, y: number, z: number): void {
    this.m.delete(`${x},${y},${z}`);
  }
  has(x: number, y: number, z: number): boolean {
    return this.m.has(`${x},${y},${z}`);
  }
  values(): BlockPlacement[] {
    return [...this.m.values()];
  }
}

const N4: ReadonlyArray<[number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** Compile a normalised design into canonical placements. Throws only on a design that normalizeDesign would reject. */
export function compileStructure(d: StructureDesign): CompiledStructure {
  const { masses, porch, doorXs, notes } = layout(d);
  const M = d.materials;
  const cells = new CellMap();
  const clear: Cell[] = [];
  const W = d.width;
  const D = d.depth;

  // bounding box of the masses (roof overhang adds 1 later)
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const m of masses) {
    minX = Math.min(minX, m.x0);
    maxX = Math.max(maxX, m.x0 + m.w - 1);
    minZ = Math.min(minZ, m.z0);
    maxZ = Math.max(maxZ, m.z0 + m.d - 1);
  }
  const floorsAt = (x: number, z: number): number => {
    let f = 0;
    for (const m of masses) if (inMass(m, x, z) && m.floors > f) f = m.floors;
    return f;
  };
  const fCache = new Map<string, number>();
  const F = (x: number, z: number): number => {
    const k = `${x},${z}`;
    let v = fCache.get(k);
    if (v === undefined) {
      v = floorsAt(x, z);
      fCache.set(k, v);
    }
    return v;
  };
  const maxFloors = Math.max(...masses.map((m) => m.floors));
  /** Wall cell at storey k: occupied there, and a 4-neighbour isn't. */
  const isWall = (x: number, z: number, k: number): boolean => F(x, z) > k && N4.some(([dx, dz]) => F(x + dx, z + dz) <= k);
  const hasSlab = (x: number, z: number, k: number): boolean => F(x, z) > 0 && F(x, z) >= k;

  // ── stairs (planned first: they cut holes in the slabs) ──
  const stairCells = new Set<string>();
  const holes = new Set<string>();
  for (let k = 0; k < d.floors - 1; k++) {
    const left = k % 2 === 0;
    const xs = left ? [1, 2, 3] : [W - 2, W - 3, W - 4];
    const z = 1;
    xs.forEach((x, j) => {
      for (let y = FLOOR_H * k + 1; y <= FLOOR_H * k + 1 + j; y++) {
        cells.set({ x, y, z, block: M.floor, role: "stairs" }, true);
        stairCells.add(`${x},${y},${z}`);
      }
      holes.add(`${x},${FLOOR_H * (k + 1)},${z}`);
      clear.push({ x, y: FLOOR_H * (k + 1), z });
    });
  }

  // ── slabs, walls, windows, trim ──
  const front = D - 1;
  const doorGap = new Set(doorXs.flatMap((x) => [`${x},1,${front}`, `${x},2,${front}`]));
  for (const x of doorXs) for (const y of [1, 2]) clear.push({ x, y, z: front });
  const windowRows = d.windows.tall ? [2, 3] : [2];
  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      const f = F(x, z);
      if (f === 0) continue;
      for (let k = 0; k <= f; k++) {
        const y = FLOOR_H * k;
        if (holes.has(`${x},${y},${z}`)) continue;
        const edge = N4.some(([dx, dz]) => !hasSlab(x + dx, z + dz, k));
        cells.set({ x, y, z, block: edge ? M.trim : M.floor, role: edge ? "trim" : "floor" });
      }
      for (let k = 0; k < f; k++) {
        if (!isWall(x, z, k)) continue;
        const wx = N4.filter(([dx]) => dx !== 0).some(([dx, dz]) => isWall(x + dx, z + dz, k));
        const wz = N4.filter(([, dz]) => dz !== 0).some(([dx, dz]) => isWall(x + dx, z + dz, k));
        const corner = wx && wz;
        for (let row = 1; row < FLOOR_H; row++) {
          const y = FLOOR_H * k + row;
          const key = `${x},${y},${z}`;
          if (doorGap.has(key)) continue;
          if (corner) {
            cells.set({ x, y, z, block: M.pillar, role: "trim" });
            continue;
          }
          if (windowRows.includes(row) && windowAt(x, z, k)) {
            cells.set({ x, y, z, block: M.window, role: "window", optional: true });
            continue;
          }
          cells.set({ x, y, z, block: M.wall, role: "wall" });
        }
      }
    }
  }

  /** Window on wall cell (x,z) at storey k: centred pattern along its straight run, never next to a corner / door / stair. */
  function windowAt(x: number, z: number, k: number): boolean {
    // outward normal
    const nrm = N4.find(([dx, dz]) => F(x + dx, z + dz) <= k);
    if (!nrm) return false;
    const [nx, nz] = nrm;
    const along: [number, number] = nx !== 0 ? [0, 1] : [1, 0];
    const sameRun = (cx: number, cz: number): boolean => isWall(cx, cz, k) && F(cx + nx, cz + nz) <= k && F(cx - nx, cz - nz) > k;
    let a = 0;
    while (sameRun(x - along[0] * (a + 1), z - along[1] * (a + 1))) a++;
    let b = 0;
    while (sameRun(x + along[0] * (b + 1), z + along[1] * (b + 1))) b++;
    // run = indices 0..n-1 (x at a); the end cells (corners) and the cell beside each stay solid wall
    const n = a + b + 1;
    const pos = a - 2;
    const len = n - 4;
    if (pos < 0 || pos >= len) return false;
    const s = d.windows.spacing;
    const offset = Math.floor(((len - 1) % s) / 2);
    if ((pos - offset) % s !== 0) return false;
    // not right beside the entrance
    if (k === 0 && z === front && doorXs.some((dx) => Math.abs(dx - x) <= 1)) return false;
    // not behind a staircase (it would look straight into the steps)
    const ix = x - nx;
    const iz = z - nz;
    if (stairCells.has(`${ix},${FLOOR_H * k + 2},${iz}`) || stairCells.has(`${ix},${FLOOR_H * k + 1},${iz}`)) return false;
    return true;
  }

  // ── doors ──
  doorXs.forEach((x, i) => {
    const hinge = doorXs.length === 2 ? (i === 0 ? "left" : "right") : "left";
    const st = (half: string): Record<string, string> => ({ half, facing: "south", hinge, open: "false" });
    cells.set({ x, y: 1, z: front, block: M.door, state: st("lower"), role: "door" }, true);
    cells.set({ x, y: 2, z: front, block: M.door, state: st("upper"), role: "door", derived: true }, true);
  });

  // ── porch ──
  if (porch) {
    for (let x = porch.x0; x < porch.x0 + porch.w; x++) {
      for (let z = porch.z0; z < porch.z0 + porch.d; z++) {
        cells.set({ x, y: 0, z, block: M.floor, role: "floor" });
        const outer = z === porch.z0 + porch.d - 1 && (x === porch.x0 || x === porch.x0 + porch.w - 1 || (porch.w >= 7 && (x - porch.x0) % 3 === 0 && x < porch.x0 + porch.w - 2));
        if (outer && d.entrance.columns) for (let y = 1; y < FLOOR_H; y++) cells.set({ x, y, z, block: M.pillar, role: "column" });
        // without columns the porch roof is a canopy held by the wall (each row rests on the one nearer the wall)
        cells.set({ x, y: FLOOR_H, z, block: M.trim, role: "roof" });
      }
    }
  }

  // ── roofs ──
  const inOtherVolume = (self: Mass, x: number, y: number, z: number): boolean => masses.some((m) => m !== self && inMass(m, x, z) && y <= FLOOR_H * m.floors);
  for (const m of masses) {
    const top = FLOOR_H * m.floors;
    if (m.roof === "flat") {
      // parapet on the ceiling's outer ring (where this mass is the tallest)
      for (let x = m.x0; x < m.x0 + m.w; x++) {
        for (let z = m.z0; z < m.z0 + m.d; z++) {
          if (F(x, z) !== m.floors) continue;
          if (!N4.some(([dx, dz]) => F(x + dx, z + dz) < m.floors)) continue;
          if (inOtherVolume(m, x, top + 1, z)) continue;
          cells.set({ x, y: top + 1, z, block: M.trim, role: "roof" });
        }
      }
      continue;
    }
    const hip = m.roof === "hip" || m.roof === "pyramid";
    // 1-block eaves; none in survival (an eave corner is diagonal to every cell the bot can stand on: out of reach)
    const ov = d.survival ? 0 : 1;
    const rx0 = m.x0 - ov;
    const rz0 = m.z0 - ov;
    const rw = m.w + 2 * ov;
    const rd = m.d + 2 * ov;
    const ridgeX = m.w >= m.d; // gable ridge along the longer side
    const span = hip ? Math.min(rw, rd) : ridgeX ? rd : rw;
    const cMax = Math.floor((span - 1) / 2);
    const rise = d.roofMaxRise;
    const r = rise > 0 ? Math.max(1, Math.ceil((cMax + 1) / rise)) : 1;
    // A gable's rows are held up by its end walls (each row is a line running from one end wall to the other); a hip has
    // none, so each of its rows is one cell deeper and rests on the row below.
    const thick = hip ? r + 1 : r;
    const block = M.roof;
    for (let ix = 0; ix < rw; ix++) {
      for (let iz = 0; iz < rd; iz++) {
        const x = rx0 + ix;
        const z = rz0 + iz;
        const s = hip ? Math.min(ix, rw - 1 - ix, iz, rd - 1 - iz) : ridgeX ? Math.min(iz, rd - 1 - iz) : Math.min(ix, rw - 1 - ix);
        const row = Math.floor(s / r);
        for (let i = row; i >= 0 && s - i * r < thick; i--) {
          const y = top + 1 + i;
          if (inOtherVolume(m, x, y, z)) continue;
          // a roof never replaces a wall/slab of a neighbouring part
          if (!cells.has(x, y, z)) cells.set({ x, y, z, block, role: "roof" });
        }
        // gable end walls: fill the triangle under the roof on the two end planes
        if (!hip) {
          const endPlane = ridgeX ? x === m.x0 || x === m.x0 + m.w - 1 : z === m.z0 || z === m.z0 + m.d - 1;
          const insideSpan = ridgeX ? z >= m.z0 && z < m.z0 + m.d : x >= m.x0 && x < m.x0 + m.w;
          if (endPlane && insideSpan) {
            for (let y = top + 1; y < top + 1 + row; y++) {
              if (inOtherVolume(m, x, y, z) || cells.has(x, y, z)) continue;
              cells.set({ x, y, z, block: M.wall, role: "wall" });
            }
          }
        }
      }
    }
  }

  // ── lights: torches on every storey's floor, a loose grid away from walls, stairs and doors ──
  if (d.lights) {
    for (let x = minX + 1; x < maxX; x++) {
      for (let z = minZ + 1; z < maxZ; z++) {
        if ((x - minX) % 5 !== 2 || (z - minZ) % 5 !== 2) continue;
        const f = F(x, z);
        for (let k = 0; k < f; k++) {
          const y = FLOOR_H * k + 1;
          if (isWall(x, z, k) || cells.has(x, y, z) || !cells.has(x, y - 1, z)) continue;
          if (N4.some(([dx, dz]) => stairCells.has(`${x + dx},${y},${z + dz}`))) continue;
          if (k === 0 && Math.abs(z - front) <= 1 && doorXs.some((dx) => Math.abs(dx - x) <= 1)) continue;
          cells.set({ x, y, z, block: "torch", role: "light", optional: true });
        }
      }
    }
  }

  // ── shift to a (0,0) min corner ──
  const all = cells.values();
  let sx0 = Infinity, sz0 = Infinity, sx1 = -Infinity, sz1 = -Infinity, ymax = 0;
  for (const p of all) {
    sx0 = Math.min(sx0, p.x);
    sz0 = Math.min(sz0, p.z);
    sx1 = Math.max(sx1, p.x);
    sz1 = Math.max(sz1, p.z);
    ymax = Math.max(ymax, p.y);
  }
  const placements = all.map((p) => ({ ...p, x: p.x - sx0, z: p.z - sz0 }));
  const clearShifted = clear.map((c) => ({ x: c.x - sx0, y: c.y, z: c.z - sz0 }));
  const blocks = placements.filter((p) => !p.derived).length;

  const parts: string[] = [`${W}x${D} ${d.floors}-floor ${M.wall}`, `${d.roof} ${M.roof} roof`];
  if (d.wings.length > 0) parts.push(`${d.wings.map((w) => w.side).join("/")} wing${d.wings.length > 1 ? "s" : ""}`);
  if (d.towers) parts.push(`${d.towers.corners === "all" ? 4 : 2} corner towers`);
  if (porch) parts.push(`porch${d.entrance.columns ? " with columns" : ""}`);
  parts.push(`${d.entrance.doors === 2 ? "double" : "single"} ${M.door}`);
  const summary = `${parts.join(", ")} (${blocks} blocks${notes.length ? `; ${notes.join("; ")}` : ""})`;
  return { placements, clear: clearShifted, sx: sx1 - sx0 + 1, sz: sz1 - sz0 + 1, height: ymax + 1, blocks, summary };
}

/** Block cap for the mode. */
export function maxStructureBlocks(d: StructureDesign): number {
  return d.survival ? STRUCTURE_LIMITS.maxBlocksSurvival : STRUCTURE_LIMITS.maxBlocksCreative;
}

/** Why a compiled design can't be built (too big), or null. */
export function structureTooBig(d: StructureDesign, c: CompiledStructure): string | null {
  const L = STRUCTURE_LIMITS;
  if (c.sx > L.maxSpan || c.sz > L.maxSpan) return `it would be ${c.sx}x${c.sz} blocks across (max ${L.maxSpan}); use a smaller body or fewer/smaller wings and towers`;
  if (c.height > L.maxHeight) return `it would be ${c.height} blocks tall (max ${L.maxHeight})`;
  const cap = maxStructureBlocks(d);
  if (c.blocks > cap) return `it needs ${c.blocks} blocks (max ${cap}${d.survival ? " in survival" : ""}); fewer floors, a smaller footprint or no towers would fit`;
  return null;
}

/** The structure blueprint: compile + orient. `orient`/`orientCell` are passed in to keep this module free of a cycle. */
export function structureBlueprint(
  design: StructureDesign,
  facing: Facing,
  orientP: (p: BlockPlacement, f: Facing, sx: number, sz: number) => BlockPlacement,
  orientC: (c: Cell, f: Facing, sx: number, sz: number) => Cell,
  dims: (f: Facing, sx: number, sz: number) => { x: number; z: number },
): Blueprint {
  const c = compileStructure(design);
  const o = dims(facing, c.sx, c.sz);
  return {
    kind: "structure",
    facing,
    size: { x: o.x, y: c.height, z: o.z },
    placements: c.placements.map((p) => orientP(p, facing, c.sx, c.sz)),
    clear: c.clear.map((q) => orientC(q, facing, c.sx, c.sz)),
    margin: 1,
    params: { design },
    summary: `${c.summary}, entrance facing ${facing}`,
  };
}
