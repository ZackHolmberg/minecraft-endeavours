import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import { NIGHT_WANDER_MAX, WANDER_MAX, groundIn, pickWanderSpot, type WanderAt } from "./wander.js";

/** Flat grass at y=63 (feet at 64), with overrides by "x,y,z" or a column rule. */
const world = (special: (x: number, y: number, z: number) => string | null = () => null): WanderAt => (p) => {
  const name = special(p.x, p.y, p.z) ?? (p.y < 63 ? "dirt" : p.y === 63 ? "grass_block" : "air");
  return { name, boundingBox: /air|water|grass$|torch/.test(name) ? "empty" : "block" };
};
const seeded = () => {
  let s = 7;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
};
const HERE = { x: 0.5, y: 64, z: 0.5 };

describe("pickWanderSpot", () => {
  it("stays inside the soft radius, on natural ground, and is worth walking to", () => {
    const rand = seeded();
    for (let i = 0; i < 50; i++) {
      const p = pickWanderSpot(world(), HERE, HERE, rand)!;
      expect(p.y).toBe(64);
      const d = Math.hypot(p.x - 0.5, p.z - 0.5);
      expect(d).toBeGreaterThanOrEqual(5);
      expect(d).toBeLessThanOrEqual(WANDER_MAX + 1);
    }
  });

  it("stays close, and well away from water, at night", () => {
    const rand = seeded();
    const river = world((x, y) => (y === 63 && x > 9 ? "water" : null));
    let picked = 0;
    for (let i = 0; i < 40; i++) {
      const p = pickWanderSpot(river, HERE, HERE, rand, true);
      if (!p) continue;
      picked++;
      expect(p.x).toBeLessThanOrEqual(0);
      expect(Math.hypot(p.x - 0.5, p.z - 0.5)).toBeLessThanOrEqual(NIGHT_WANDER_MAX + 1);
    }
    expect(picked).toBeGreaterThan(20);
  });

  it("never picks water, a build or its yard", () => {
    const rand = seeded();
    // everything east is a lake, everything west is a plank floor; only a strip along z is free
    const at = world((x, y) => (y === 63 && x > 3 ? "water" : y === 63 && x < -6 ? "oak_planks" : null));
    let picked = 0;
    for (let i = 0; i < 60; i++) {
      const p = pickWanderSpot(at, HERE, HERE, rand);
      if (!p) continue;
      picked++;
      expect(p.x).toBeLessThanOrEqual(3);
      expect(p.x).toBeGreaterThanOrEqual(-4);
    }
    expect(picked).toBeGreaterThan(5);
  });

  it("gives up when nothing is natural", () => {
    expect(pickWanderSpot(world((_x, y) => (y === 63 ? "stone_bricks" : y < 63 ? "bricks" : null)), HERE, HERE, seeded())).toBeNull();
  });
});

describe("groundIn", () => {
  it("finds the ground nearest to the group's height, up or down a slope", () => {
    const hill = world((x, y) => (x > 0 ? (y <= 66 ? "stone" : "air") : null));
    expect(groundIn(hill, 1, 64, 0)).toEqual(new Vec3(1, 67, 0));
    expect(groundIn(world(), 0, 68, 0)).toEqual(new Vec3(0, 64, 0));
    expect(groundIn(world(), 0, 76, 0)).toEqual(new Vec3(0, 64, 0));
    expect(groundIn(world(), 0, 90, 0)).toBeNull();
  });
});
