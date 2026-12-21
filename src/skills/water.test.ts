import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import { FALLING_WATER_COST, FLOWING_WATER_COST, lowCarpetCost, SUBMERGED_COST, waterStepCost, WATERY_BLOCKS } from "./pathfinder-config.js";
import { carpetStepTarget, cornerWaypoint, shouldReleaseJump, swimDigTarget } from "./path-assist.js";

const water = (level: number) => ({ name: "water", getProperties: () => ({ level }) });

describe("waterStepCost (the planner can't see currents, so moving water costs extra)", () => {
  it("still water and dry cells cost nothing extra", () => {
    expect(waterStepCost(water(0))).toBe(0);
    expect(waterStepCost({ name: "air" })).toBe(0);
    expect(waterStepCost({ name: "kelp" })).toBe(0); // kelp grows in still source water
  });
  it("flowing water costs more, falling water and bubble columns far more", () => {
    expect(waterStepCost(water(1))).toBe(FLOWING_WATER_COST);
    expect(waterStepCost(water(7))).toBe(FLOWING_WATER_COST);
    expect(waterStepCost(water(8))).toBe(FALLING_WATER_COST);
    expect(waterStepCost({ name: "bubble_column" })).toBe(FALLING_WATER_COST);
    expect(FALLING_WATER_COST).toBeGreaterThan(FLOWING_WATER_COST);
  });
  it("prices cells under the surface above surface swims (a dive is allowed, just dearer)", () => {
    expect(waterStepCost(water(0), water(0))).toBe(SUBMERGED_COST);
    expect(waterStepCost(water(3), water(0))).toBe(SUBMERGED_COST + FLOWING_WATER_COST);
    expect(waterStepCost({ name: "kelp_plant" }, { name: "kelp" })).toBe(SUBMERGED_COST);
    expect(waterStepCost(water(0), { name: "air" })).toBe(0); // swimming at the surface
    expect(waterStepCost({ name: "air" }, water(0))).toBe(0); // air under a ceiling of water is not a swim
  });
  it("treats water plants and bubble columns as water", () => {
    expect([...WATERY_BLOCKS]).toEqual(["kelp", "kelp_plant", "seagrass", "tall_seagrass", "bubble_column"]);
  });
});

describe("swimDigTarget (dig for the path while swimming)", () => {
  const swimming = { inWater: true, onGround: false, pathfinderDigging: false };
  const clay = () => ({ name: "clay", boundingBox: "block" as const });

  it("picks the next node's first block when swimming", () => {
    const path = [{ x: 1, y: 60, z: 0, toBreak: [{ x: 1, y: 61, z: 0 }] }];
    const t = swimDigTarget(swimming, path, clay);
    expect(t?.pos).toEqual(new Vec3(1, 61, 0));
    expect(t?.node).toBe(path[0]);
  });

  it("leaves it to the pathfinder on the ground, out of water, or while it digs", () => {
    const path = [{ x: 1, y: 60, z: 0, toBreak: [{ x: 1, y: 61, z: 0 }] }];
    expect(swimDigTarget({ ...swimming, onGround: true }, path, clay)).toBeNull();
    expect(swimDigTarget({ ...swimming, inWater: false }, path, clay)).toBeNull();
    expect(swimDigTarget({ ...swimming, pathfinderDigging: true }, path, clay)).toBeNull();
    expect(swimDigTarget(swimming, [{ x: 1, y: 60, z: 0, toBreak: [] }], clay)).toBeNull();
  });

  it("drops a block that is already gone, so the pathfinder moves on", () => {
    const path = [{ x: 1, y: 60, z: 0, toBreak: [{ x: 1, y: 61, z: 0 }] }];
    expect(swimDigTarget(swimming, path, () => ({ name: "water", boundingBox: "empty" }))).toBeNull();
    expect(path[0]!.toBreak).toEqual([]);
  });
});

describe("shouldReleaseJump (the executor holds jump in water)", () => {
  const open = { inWater: true, feetY: 59.2, tightCeiling: false };
  it("sinks to a node more than ~half a block below the feet", () => {
    expect(shouldReleaseJump(open, { y: 56 })).toBe(true);
    expect(shouldReleaseJump(open, { y: 59 })).toBe(false);
    expect(shouldReleaseJump(open, { y: 60 })).toBe(false);
  });
  it("under a tight ceiling, holds the feet at the next node's height", () => {
    expect(shouldReleaseJump({ ...open, tightCeiling: true }, { y: 59 })).toBe(true); // at height: stop rising into it
    expect(shouldReleaseJump({ ...open, feetY: 58.7, tightCeiling: true }, { y: 59 })).toBe(false); // below: rise
  });
  it("leaves the executor alone out of water or with no node", () => {
    expect(shouldReleaseJump({ ...open, inWater: false }, { y: 56 })).toBe(false);
    expect(shouldReleaseJump(open, undefined)).toBe(false);
  });
});

describe("cornerWaypoint (a diagonal swim step past a blocked corner goes via the open side cell's centre)", () => {
  // The live spot: feet at -4845.3 / 442.7 (cell -4846, 442), next node -4844.5 / 443.5 (cell -4845, 443); the x-side
  // cell (-4845, 442) has moss at head height, the z-side cell (-4846, 443) is open.
  const feet = { x: -4845.3, z: 442.7 };
  const next = { x: -4844.5, z: 443.5 };
  it("heads for the centre of the open side cell", () => {
    expect(cornerWaypoint(feet, next, (x, z) => !(x === -4845 && z === 442))).toEqual({ x: -4845.5, z: 443.5 });
    expect(cornerWaypoint(feet, next, (x, z) => !(x === -4846 && z === 443))).toEqual({ x: -4844.5, z: 442.5 });
  });
  it("leaves open corners, straight steps and dead ends to the executor", () => {
    expect(cornerWaypoint(feet, next, () => true)).toBeNull();
    expect(cornerWaypoint(feet, { x: -4845.5, z: 443.5 }, () => false)).toBeNull(); // straight step
    expect(cornerWaypoint(feet, next, () => false)).toBeNull();
  });
});

describe("low carpets (a step onto a carpet under a 2-high roof, which the physics can't make)", () => {
  // The live spot: feet at -4747.68 54 470.57, next node -4747.5 54.0625 471.5 on a moss carpet, stone at y=56.
  const feet = { x: -4747.68, y: 54, z: 470.57 };
  const next = { x: -4747.5, y: 54.0625, z: 471.5 };
  const world = (x: number, y: number, z: number) => ({
    carpet: x === -4748 && y === 54 && z === 471,
    solid: x === -4748 && y === 56 && z === 471,
  });
  it("breaks the carpet first when stepping up onto it under the roof", () => {
    expect(carpetStepTarget({ onGround: true, feet }, next, world)).toEqual({ x: -4748, y: 54, z: 471 });
  });
  it("leaves it alone with headroom, on the same level, off the ground, or far off", () => {
    expect(carpetStepTarget({ onGround: true, feet }, next, (x, y, z) => ({ ...world(x, y, z), solid: false }))).toBeNull();
    expect(carpetStepTarget({ onGround: true, feet: { ...feet, y: 54.0625 } }, next, world)).toBeNull();
    expect(carpetStepTarget({ onGround: false, feet }, next, world)).toBeNull();
    expect(carpetStepTarget({ onGround: true, feet: { ...feet, z: 468.5 } }, next, world)).toBeNull();
  });
  it("prices the planner: a little extra if natural, impassable if not (could be a build)", () => {
    expect(lowCarpetCost(false, false)).toBe(0);
    expect(lowCarpetCost(true, true)).toBeLessThan(10);
    expect(lowCarpetCost(true, false)).toBeGreaterThan(100);
  });
});
