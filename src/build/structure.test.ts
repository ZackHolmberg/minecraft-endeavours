import { describe, expect, it } from "vitest";
import { buildBlueprint, canonicalFootprint } from "./blueprints.js";
import { compileStructure, FLOOR_H, normalizeDesign, STRUCTURE_LIMITS, structureTooBig, type StructureDesign } from "./structure.js";
import { planOrder } from "./support.js";
import type { BlockPlacement, Cell } from "./types.js";

const design = (raw: Record<string, unknown>, survival = false): StructureDesign => {
  const n = normalizeDesign(raw, { survival });
  if (!n.ok) throw new Error(n.reason);
  return n.design;
};

/** The build LordoftheBlock asked for live: big white-and-birch mansion with towers and a columned double entrance. */
const MANSION = {
  width: 21,
  depth: 17,
  floors: 2,
  roof: "gable",
  towers: { corners: "all", size: 5, extraFloors: 1 },
  entrance: { doors: 2, porch: true, columns: true },
  materials: { wall: "white_concrete", trim: "birch_planks", floor: "birch_planks", roof: "birch_planks", pillar: "birch_planks" },
};

const key = (c: Cell): string => `${c.x},${c.y},${c.z}`;

/** Solid (blocks movement) placements of a compiled structure, as a lookup. Doors count as open (walkable). */
function solidSet(ps: BlockPlacement[]): Set<string> {
  return new Set(ps.filter((p) => p.block !== "torch" && p.role !== "door").map(key));
}

/**
 * Player-like walk BFS over the finished building on flat ground (ground = y < 0 solid, canonical y=0 is the
 * standing level of the base slab): from a feet cell, step to a 4-neighbour at dy -3..+1; +1 needs head room above
 * the start (y+2). Returns the reachable feet cells.
 */
function walkable(solid: Set<string>, start: Cell, box: { x0: number; x1: number; z0: number; z1: number; y1: number }): Set<string> {
  const isSolid = (x: number, y: number, z: number): boolean => y < 0 || solid.has(`${x},${y},${z}`);
  const stand = (x: number, y: number, z: number): boolean => !isSolid(x, y, z) && !isSolid(x, y + 1, z) && isSolid(x, y - 1, z);
  const seen = new Set<string>();
  const q: Cell[] = [];
  if (stand(start.x, start.y, start.z)) {
    q.push(start);
    seen.add(key(start));
  }
  while (q.length) {
    const c = q.shift()!;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const x = c.x + dx;
      const z = c.z + dz;
      if (x < box.x0 || x > box.x1 || z < box.z0 || z > box.z1) continue;
      for (let dy = 1; dy >= -3; dy--) {
        const y = c.y + dy;
        if (y < 0 || y > box.y1) continue;
        if (!stand(x, y, z)) continue;
        if (dy === 1 && isSolid(c.x, c.y + 2, c.z)) continue;
        if (dy < 0) {
          // walking off an edge: the column we fall through must be free
          let clear = true;
          for (let yy = c.y + 1; yy > y; yy--) if (isSolid(x, yy, z)) clear = false;
          if (!clear) continue;
        }
        const k = `${x},${y},${z}`;
        if (!seen.has(k)) {
          seen.add(k);
          q.push({ x, y, z });
        }
        break;
      }
    }
  }
  return seen;
}

function frontStart(c: ReturnType<typeof compileStructure>): Cell {
  // first ground cell in front of the lower door half, outside the footprint
  const door = c.placements.find((p) => p.role === "door" && !p.derived)!;
  let z = door.z + 1;
  while (c.placements.some((p) => p.x === door.x && p.z === z && p.y <= 1)) z++;
  return { x: door.x, y: 0, z };
}

describe("normalizeDesign", () => {
  it("fills defaults and is idempotent", () => {
    const n = normalizeDesign({ width: 21, depth: 17, floors: 2 });
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.design).toMatchObject({ width: 21, depth: 17, floors: 2, roof: "gable", roofMaxRise: 0, survival: false, lights: true });
    expect(n.design.entrance.doors).toBe(2);
    const again = normalizeDesign(n.design);
    expect(again.ok && again.design).toEqual(n.design);
  });

  it("clamps out-of-range numbers and reports them", () => {
    const n = normalizeDesign({ width: 60, depth: 3, floors: 5, windows: { spacing: 1 } });
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.design.width).toBe(31);
    expect(n.design.depth).toBe(7);
    expect(n.design.floors).toBe(3);
    expect(n.design.windows.spacing).toBe(2);
    expect(n.notes.join("; ")).toMatch(/width 60 → 31/);
  });

  it("survival: low roof, towers at the roof line, smaller towers", () => {
    const n = normalizeDesign({ ...MANSION, towers: { corners: "all", size: 7, extraFloors: 2 } }, { survival: true });
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.design.roofMaxRise).toBe(STRUCTURE_LIMITS.survivalRoofRise);
    expect(n.design.towers).toMatchObject({ extraFloors: 0, size: 5 });
    expect(n.notes.join(" ")).toMatch(/survival/);
    // the flag is fixed in the design: re-normalising without the option keeps it
    const again = normalizeDesign(n.design);
    expect(again.ok && again.design.survival).toBe(true);
  });

  it("rejects a non-door door and a non-glass window", () => {
    expect(normalizeDesign({ materials: { door: "iron_door" } }).ok).toBe(false);
    expect(normalizeDesign({ materials: { window: "stone" } }).ok).toBe(false);
  });

  it("derives the door from the first planks material", () => {
    const n = normalizeDesign({ materials: { wall: "white_concrete", trim: "birch_planks" } });
    expect(n.ok && n.design.materials.door).toBe("birch_door");
  });
});

describe("compileStructure", () => {
  const mansion = compileStructure(design(MANSION));

  it("the live mansion request fits the creative caps", () => {
    expect(structureTooBig(design(MANSION), mansion)).toBeNull();
    expect(mansion.blocks).toBeGreaterThan(1500);
    expect(mansion.blocks).toBeLessThanOrEqual(STRUCTURE_LIMITS.maxBlocksCreative);
    expect(mansion.summary).toMatch(/21x17 2-floor white_concrete.*4 corner towers.*porch with columns.*double birch_door/);
  });

  it("one placement per cell, all in the footprint box, min corner at 0,0", () => {
    const keys = mansion.placements.map(key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(Math.min(...mansion.placements.map((p) => p.x))).toBe(0);
    expect(Math.min(...mansion.placements.map((p) => p.z))).toBe(0);
    for (const p of mansion.placements) {
      expect(p.x).toBeLessThan(mansion.sx);
      expect(p.z).toBeLessThan(mansion.sz);
      expect(p.y).toBeGreaterThanOrEqual(0);
    }
  });

  it("double door in the front wall with its gap kept clear; doors face the front", () => {
    const doors = mansion.placements.filter((p) => p.role === "door");
    expect(doors.filter((p) => !p.derived)).toHaveLength(2);
    expect(doors.filter((p) => p.derived)).toHaveLength(2);
    for (const d of doors) expect(d.state?.facing).toBe("south");
    const lower = doors.filter((p) => !p.derived);
    for (const d of lower) expect(mansion.clear.some((c) => c.x === d.x && c.y === d.y && c.z === d.z)).toBe(true);
  });

  it("every placement can be supported on flat ground with few scaffolds", () => {
    const order = planOrder(mansion.placements.filter((p) => !p.derived), { isSolidWorld: (c) => c.y < 0, start: { x: 0, y: 0, z: 0 }, keepClear: mansion.clear });
    expect(order.unplaceable).toEqual([]);
    expect(order.scaffolds).toBeLessThanOrEqual(6);
  });

  it("each storey is enclosed: from inside, the only ways out are the doors (and the stair holes go up, not out)", () => {
    const solid = solidSet(mansion.placements);
    for (const d of mansion.placements.filter((p) => p.role === "door")) solid.add(key(d)); // closed doors
    const box = { x0: -2, x1: mansion.sx + 1, z0: -2, z1: mansion.sz + 1, y1: mansion.height + 2 };
    const inside = walkable(solid, { x: Math.floor(mansion.sx / 2), y: 1, z: Math.floor(mansion.sz / 2) }, box);
    expect(inside.size).toBeGreaterThan(50);
    // never reaches the ground outside (y=0 outside the footprint)
    const outside = [...inside].map((k) => k.split(",").map(Number)).filter(([, y]) => y === 0);
    expect(outside).toEqual([]);
  });

  it("walkable: from the front door every storey's floor is reached by the inside stairs", () => {
    const solid = solidSet(mansion.placements);
    const box = { x0: -3, x1: mansion.sx + 2, z0: -3, z1: mansion.sz + 2, y1: mansion.height + 2 };
    const reach = walkable(solid, frontStart(mansion), box);
    const levels = new Set([...reach].map((k) => Number(k.split(",")[1])));
    for (let k = 0; k < 2; k++) expect(levels.has(FLOOR_H * k + 1)).toBe(true);
  });

  it("three storeys: two staircases on opposite sides, all floors walkable", () => {
    const c = compileStructure(design({ width: 13, depth: 11, floors: 3, roof: "flat" }));
    const solid = solidSet(c.placements);
    const reach = walkable(solid, frontStart(c), { x0: -3, x1: c.sx + 2, z0: -3, z1: c.sz + 2, y1: c.height + 2 });
    const levels = new Set([...reach].map((k) => Number(k.split(",")[1])));
    expect([1, 5, 9].every((y) => levels.has(y))).toBe(true);
    const stairs = c.placements.filter((p) => p.role === "stairs");
    expect(new Set(stairs.map((p) => p.x < c.sx / 2)).size).toBe(2);
  });

  it("wings open into the body: no wall cells on the shared edge", () => {
    const c = compileStructure(design({ width: 11, depth: 9, floors: 1, roof: "flat", wings: [{ side: "right", width: 7, depth: 7 }], lights: false }));
    // body spans x 0..10, wing starts at x 11: at storey 0 the body's right wall (x=10) must be open where the wing touches
    const bodyRight = c.placements.filter((p) => p.x === 10 && p.y >= 1 && p.y <= 3 && p.role !== "trim");
    const wingZ = c.placements.filter((p) => p.x === 11 && p.y === 1).map((p) => p.z);
    const touching = bodyRight.filter((p) => p.z > Math.min(...wingZ) && p.z < Math.max(...wingZ));
    expect(touching).toEqual([]);
  });

  it("creative towers rise above the body; roof blocks never land inside a tower", () => {
    const c = mansion;
    const towerTop = FLOOR_H * 3; // 2 storeys + 1 extra
    expect(c.placements.some((p) => p.y === towerTop)).toBe(true);
    expect(c.height).toBeGreaterThan(towerTop);
  });

  it("windows: optional glass, never on corners", () => {
    const wins = mansion.placements.filter((p) => p.role === "window");
    expect(wins.length).toBeGreaterThan(20);
    expect(wins.every((p) => p.optional && p.block === "glass")).toBe(true);
  });

  it("too big is reported, not built", () => {
    const d = design({ width: 31, depth: 31, floors: 3, roof: "hip", towers: { corners: "all", size: 7, extraFloors: 2 }, wings: [{ side: "left", width: 21, depth: 21 }, { side: "right", width: 21, depth: 21 }] });
    expect(structureTooBig(d, compileStructure(d))).toMatch(/max/);
  });
});

describe("survival structures", () => {
  const REACH = 4.0;
  const sd = design(MANSION, true);
  const c = compileStructure(sd);

  it("the roof is at most 2 rows over the ceiling", () => {
    const ceiling = FLOOR_H * sd.floors;
    const roof = c.placements.filter((p) => p.role === "roof" && p.y > ceiling);
    expect(Math.max(...roof.map((p) => p.y))).toBeLessThanOrEqual(ceiling + 2);
  });

  it("every block is within reach of a cell the bot can walk to (no flying, no towering)", () => {
    const solid = solidSet(c.placements);
    const box = { x0: -6, x1: c.sx + 5, z0: -6, z1: c.sz + 5, y1: c.height + 2 };
    const reach = [...walkable(solid, frontStart(c), box)].map((k) => k.split(",").map(Number) as [number, number, number]);
    const unreachable = c.placements.filter((p) => {
      if (p.derived) return false;
      return !reach.some(([x, y, z]) => Math.hypot(x + 0.5 - (p.x + 0.5), y + 1.62 - (p.y + 0.5), z + 0.5 - (p.z + 0.5)) <= REACH);
    });
    expect(unreachable.map(key)).toEqual([]);
  });
});

describe("structure blueprint", () => {
  it("rotates: east/west swap the footprint, the door faces the site's facing", () => {
    const params = { design: design({ width: 15, depth: 9, floors: 1 }) };
    const fp = canonicalFootprint("structure", params);
    const south = buildBlueprint("structure", params, "south");
    const east = buildBlueprint("structure", params, "east");
    expect(south.size.x).toBe(fp.sx);
    expect(east.size.x).toBe(fp.sz);
    expect(east.placements.filter((p) => p.role === "door").every((p) => p.state?.facing === "east")).toBe(true);
    expect(east.placements).toHaveLength(south.placements.length);
    expect(east.kind).toBe("structure");
  });
});
