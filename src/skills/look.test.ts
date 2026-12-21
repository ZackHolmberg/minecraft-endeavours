import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import { compassOf, formatBuild, formatTerrain, inspectBuild, isBuildName, isOpenName, surveyTerrain, type BuildReport, type LookAt } from "./look.js";

/** In-memory world: grass at y=63 over dirt, air above, loaded within |x|,|z| <= `edge`; `light` maps air cells. */
class World {
  blocks = new Map<string, string>();
  constructor(public edge = 60, public light: (p: Vec3) => number = () => 0) {}
  set(x: number, y: number, z: number, name: string): void {
    this.blocks.set(`${x},${y},${z}`, name);
  }
  fill(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, name: string): void {
    for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++)
      for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++)
        for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) this.set(x, y, z, name);
  }
  name(x: number, y: number, z: number): string {
    return this.blocks.get(`${x},${y},${z}`) ?? (y > 63 ? "air" : y === 63 ? "grass_block" : "dirt");
  }
  at: LookAt = (p) => {
    if (Math.abs(p.x) > this.edge || Math.abs(p.z) > this.edge) return null;
    const name = this.name(p.x, p.y, p.z);
    return { name, light: isOpenName(name) ? this.light(p) : 0, biome: "plains" };
  };
}

/** 7x7 plank house on the grass: floor y=64, walls y=65-67, flat roof y=68, door north, glass east and west. */
function house(w: World, ox = 0, oz = 0): void {
  w.fill(ox, 64, oz, ox + 6, 64, oz + 6, "oak_planks");
  w.fill(ox, 65, oz, ox + 6, 67, oz + 6, "oak_planks");
  w.fill(ox + 1, 65, oz + 1, ox + 5, 67, oz + 5, "air");
  w.fill(ox, 68, oz, ox + 6, 68, oz + 6, "oak_planks");
  w.set(ox + 3, 65, oz, "oak_door");
  w.set(ox + 3, 66, oz, "oak_door");
  w.set(ox, 66, oz + 3, "glass_pane");
  w.set(ox + 6, 66, oz + 3, "glass_pane");
}

const found = (r: ReturnType<typeof inspectBuild>): BuildReport => {
  if (!r.found) throw new Error(`expected a build: ${r.reason}`);
  return r;
};

describe("block classes", () => {
  it("tells placed blocks from terrain and open cells from solid ones", () => {
    for (const n of ["oak_planks", "cobblestone", "glass_pane", "torch", "stripped_oak_log", "white_wool", "hay_block", "farmland"]) expect(isBuildName(n)).toBe(true);
    for (const n of ["stone", "grass_block", "dirt", "oak_leaves", "iron_ore", "sand", "water"]) expect(isBuildName(n)).toBe(false);
    for (const n of ["air", "short_grass", "torch", "poppy", "white_carpet", "snow"]) expect(isOpenName(n)).toBe(true);
    for (const n of ["stone", "oak_planks", "oak_leaves", "water", "glass"]) expect(isOpenName(n)).toBe(false);
  });

  it("names compass directions (north = -z)", () => {
    expect(compassOf(0, -5)).toBe("north");
    expect(compassOf(5, 0)).toBe("east");
    expect(compassOf(3, 3)).toBe("south-east");
    expect(compassOf(-4, -4)).toBe("north-west");
    expect(compassOf(0, 0)).toBe("here");
  });
});

describe("inspectBuild", () => {
  it("measures a plain plank house: size, door, windows, flat roof, dark inside", () => {
    const w = new World();
    house(w);
    const r = found(inspectBuild(w.at, new Vec3(3, 64, -3), { viewer: new Vec3(3, 64, -6) }));
    expect(r.size).toEqual({ width: 7, depth: 7, height: 5 });
    expect(r.doors).toBe(1);
    expect(r.doorSides).toEqual(["north"]);
    expect(r.windows).toBe(2);
    expect(r.windowSides.sort()).toEqual(["east", "west"]);
    expect(r.roof).toEqual({ coveredPct: 100, shape: "flat", rise: 0, stairTop: false });
    expect(r.inside).toEqual({ floorTiles: 25, ceiling: 3, enclosedPct: 100, darkTiles: 25 });
    expect(r.lights).toBe(0);
    expect(r.symmetry).toEqual({ axis: "east-west", pct: 100 });
    expect(r.direction).toBe("south");
    expect(r.materials[0]).toEqual({ name: "oak_planks", count: r.blocks - 4 });
    expect(r.notes).toEqual(expect.arrayContaining([
      "no light source on it or inside",
      "25 dark floor tiles inside (light 0): hostile mobs can spawn there at night",
      "flat roof",
      "no detail blocks (stairs, slabs, fences, trapdoors, walls)",
    ]));
    expect(r.notes.some((n) => n.startsWith("almost all oak_planks"))).toBe(true);
    expect(r.notes).not.toContain("no door");
    expect(r.notes).not.toContain("no windows");
  });

  it("sees torches, a sloped stair roof, gaps and contents", () => {
    const w = new World(60, (p) => Math.max(0, 14 - (Math.abs(p.x - 3) + Math.abs(p.z - 3)) * 4));
    house(w);
    w.set(3, 65, 3, "torch");
    w.set(1, 65, 5, "chest");
    w.set(5, 65, 5, "red_bed");
    w.set(5, 65, 4, "red_bed");
    // A stair ridge over the middle row and a hole in the roof.
    w.fill(1, 69, 3, 5, 69, 3, "oak_stairs");
    w.fill(1, 68, 1, 2, 68, 2, "air");
    const r = found(inspectBuild(w.at, new Vec3(3, 65, 3)));
    expect(r.lights).toBe(1);
    expect(r.roof!.shape).toBe("sloped");
    expect(r.roof!.coveredPct).toBe(84); // 4 of 25 inside columns open
    // Of the four far corners, one is under the roof hole, one has a chest and one a bed (mobs cannot spawn on those).
    expect(r.inside!.darkTiles).toBe(1);
    expect(r.inside!.floorTiles).toBe(21); // 25 inside columns minus the 4 under the hole
    expect(r.contents).toEqual(expect.arrayContaining([{ name: "chest", count: 1 }, { name: "bed", count: 1 }]));
    expect(r.details.stairs).toBe(5);
    expect(r.notes).toContain("roof has gaps: 16% of the inside is open to the sky");
    expect(r.notes).not.toContain("no light source on it or inside");
  });

  it("flags a house with no door, no windows and a wall gap", () => {
    const w = new World();
    house(w);
    w.set(3, 65, 0, "oak_planks");
    w.set(3, 66, 0, "oak_planks");
    w.set(0, 66, 3, "oak_planks");
    w.set(6, 66, 3, "oak_planks");
    w.fill(6, 65, 1, 6, 65, 2, "air"); // a 2-block hole in the east wall
    const r = found(inspectBuild(w.at, new Vec3(3, 65, 3)));
    expect(r.notes).toEqual(expect.arrayContaining(["no door", "no windows"]));
    expect(r.notes.some((n) => n.startsWith("walls have openings"))).toBe(true);
    expect(r.inside!.enclosedPct).toBeLessThan(100);
  });

  it("ignores natural trees but measures a log cabin", () => {
    const w = new World();
    w.fill(0, 64, 0, 0, 68, 0, "oak_log");
    w.fill(-2, 67, -2, 2, 69, 2, "oak_leaves");
    w.fill(0, 64, 0, 0, 68, 0, "oak_log");
    expect(inspectBuild(w.at, new Vec3(0, 64, 3)).found).toBe(false);

    w.fill(20, 64, 0, 24, 67, 4, "spruce_log");
    w.fill(21, 64, 1, 23, 66, 3, "air");
    w.fill(20, 68, 0, 24, 68, 4, "spruce_planks");
    const r = found(inspectBuild(w.at, new Vec3(22, 64, -2)));
    expect(r.size).toEqual({ width: 5, depth: 5, height: 5 });
    expect(r.materials[0]!.name).toBe("spruce_log");
  });

  it("picks the build nearest the player, not a stray torch, and reports when there is none", () => {
    const w = new World();
    house(w, 0, 0);
    house(w, 30, 0);
    w.set(28, 64, 3, "torch");
    const r = found(inspectBuild(w.at, new Vec3(29, 64, 3)));
    expect(r.min.x).toBe(30);
    expect(inspectBuild(new World().at, new Vec3(0, 64, 0))).toEqual({ found: false, reason: "no player-built blocks within 12 blocks" });
  });

  it("formats one readable paragraph", () => {
    const w = new World();
    house(w);
    const text = formatBuild(inspectBuild(w.at, new Vec3(3, 64, -3), { viewer: new Vec3(3, 64, -10) }));
    expect(text).toContain("7 wide (east-west) x 7 deep (north-south) x 5 tall");
    expect(text).toContain("doors 1 (north side)");
    expect(text).toContain("roof: flat, covers 100% of the inside");
    expect(text).toContain("inside: 25 floor tiles, ceiling 3 high, 100% enclosed, 25 dark (light 0)");
    expect(text).toContain("blocks south of you");
    expect(text.length).toBeLessThan(1200);
  });
});

describe("surveyTerrain", () => {
  /** Flat grass with a gentle hill east, a lake north, a wall south, lava west and a tree south-east. */
  function land(): World {
    const w = new World();
    for (let x = 10; x <= 60; x++) {
      const top = 63 + Math.min(6, x - 9);
      w.fill(x, 64, -60, x, top, 60, "grass_block");
      w.fill(x, 64, -60, x, top - 1, 60, "dirt");
    }
    w.fill(-8, 63, -40, 8, 63, -12, "water");
    w.fill(-60, 64, 15, 60, 68, 15, "stone");
    w.fill(-24, 63, -2, -20, 63, 2, "lava");
    w.fill(8, 64, 8, 8, 68, 8, "oak_log");
    w.fill(6, 67, 6, 10, 69, 10, "oak_leaves");
    w.fill(8, 64, 8, 8, 68, 8, "oak_log");
    return w;
  }
  const ray = (t: ReturnType<typeof surveyTerrain>, label: string) => t.rays.find((r) => r.label === label)!;

  it("reports slope, water, lava, walls and trees per direction", () => {
    const t = surveyTerrain(land().at, new Vec3(0.5, 64, 0.5), { range: 40 });
    expect(t.rays).toHaveLength(8);
    const east = ray(t, "east");
    expect(east.climb).toBe(6);
    expect(east.steepSteps).toBe(0);
    const north = ray(t, "north");
    expect(north.firstWater).toBe(12);
    expect(north.waterBlocks).toBe(29);
    const south = ray(t, "south");
    expect(south.steepSteps).toBe(1); // a 5-high wall at z=15
    const west = ray(t, "west");
    expect(west.firstLava).toBe(20);
    const se = ray(t, "south-east");
    expect(se.trees).toBe(1);
    expect(se.steepSteps).toBe(0); // walked under the canopy and round the trunk, not over it
    expect(se.cliffs).toBe(0);
    expect(t.easiest).not.toBe("west");
    expect(t.easiest).not.toBe("south");
    expect(t.biome).toBe("plains");
  });

  it("stops at the edge of the loaded world", () => {
    const t = surveyTerrain(new World(30).at, new Vec3(0.5, 64, 0.5), { range: 60 });
    const n = ray(t, "north");
    expect(n.unloadedAt).toBe(31);
    expect(n.reach).toBe(30);
  });

  it("compares three routes toward a target", () => {
    const t = surveyTerrain(land().at, new Vec3(0.5, 64, 0.5), { toward: new Vec3(0, 64, -45) });
    expect(t.target).toEqual({ direction: "north", distance: 46, rise: 0 });
    expect(t.rays.map((r) => r.label)).toEqual(["straight", "bearing left", "bearing right"]);
    expect(ray(t, "straight").firstWater).toBe(12);
    expect(ray(t, "bearing left").direction).toBe("north-west");
    const text = formatTerrain(t);
    expect(text).toContain("toward the target 46 blocks north");
    expect(text).toContain("straight (north)");
    expect(text).toContain("Easiest ground:");
  });

  it("formats each direction on one line", () => {
    const text = formatTerrain(surveyTerrain(land().at, new Vec3(0.5, 64, 0.5), { range: 40 }));
    expect(text).toContain("east, 40m: rises 6");
    expect(text).toContain("north, 40m: flat");
    expect(text).toContain("water from 12m");
    expect(text).toContain("LAVA at 20m");
    expect(text.length).toBeLessThan(1500);
  });
});

describe("surveyTerrain underground", () => {
  /** Solid stone from y=40 to y=80 with a tunnel east (floor y=49) that meets a shaft open to the sky at x=29..31. */
  function cave(): World {
    const w = new World();
    w.fill(-60, 40, -60, 60, 80, 60, "stone");
    w.fill(-5, 50, -1, 31, 52, 1, "air");
    w.fill(29, 50, -1, 31, 80, 1, "air");
    return w;
  }

  it("says there is no open sky and names the nearest way out", () => {
    const t = surveyTerrain(cave().at, new Vec3(0.5, 50, 0.5), { range: 40 });
    expect(t.underground).toEqual({ solidAbove: 28, nearestSky: { label: "east", direction: "east", distance: 29 } });
    const east = t.rays.find((r) => r.label === "east")!;
    expect(east.firstSky).toBe(29);
    expect(east.climb).toBe(0); // the tunnel floor, not the hill on top
    const west = t.rays.find((r) => r.label === "west")!;
    expect(west.firstSky).toBeNull();
    expect(west.wallAt).toBe(6); // the tunnel ends at x=-5
    expect(t.rays.find((r) => r.label === "north")!.wallAt).toBe(2); // straight into the tunnel wall, not up through it
    const text = formatTerrain(t);
    expect(text).toContain("NO OPEN SKY ABOVE (a cave, tunnel or roof, 28 solid blocks overhead); open sky seen east at 29m (for the actual way out: planRoute to the surface).");
    expect(text).toContain("open sky from 29m");
  });

  it("says when no direction reaches the sky", () => {
    const t = surveyTerrain(cave().at, new Vec3(0.5, 50, 0.5), { range: 16 });
    expect(t.underground!.nearestSky).toBeNull();
    expect(formatTerrain(t)).toContain("no open sky along these straight lines");
  });

  it("ignores the sky light the chunk reports (unreliable live): only blocks overhead count", () => {
    const w = new World();
    const lit: LookAt = (p) => {
      const b = w.at(p);
      return b && { ...b, skyLight: p.x >= 10 ? 15 : 3 };
    };
    const t = surveyTerrain(lit, new Vec3(0.5, 64, 0.5), { range: 20 });
    expect(t.underground).toBeNull(); // sky light 3 here, but nothing overhead: open sky
    expect(t.rays.find((r) => r.label === "east")!.firstSky).toBe(1);
  });

  it("is not underground on open ground", () => {
    const t = surveyTerrain(new World().at, new Vec3(0.5, 64, 0.5), { range: 16 });
    expect(t.underground).toBeNull();
    expect(formatTerrain(t)).not.toContain("NO OPEN SKY");
  });
});
