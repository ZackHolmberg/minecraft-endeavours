import { describe, expect, it } from "vitest";
import type { Vec3 } from "vec3";
import { dist3 } from "./group.js";
import { pickRetreat } from "./retreat.js";
import type { P3 } from "./types.js";

const P = (x: number, z = 0, y = 64): P3 => ({ x, y, z });
/** Flat grass at y 63, with water instead where `wet` says so. */
const flat = (wet: (x: number, z: number) => boolean = () => false) => (p: Vec3) =>
  p.y > 63 ? { name: "air", boundingBox: "empty" } : wet(p.x, p.z) ? { name: "water", boundingBox: "empty" } : { name: "grass_block", boundingBox: "block" };
const open = () => true;

describe("pickRetreat", () => {
  it("runs away from the mob, never past it", () => {
    const spot = pickRetreat(flat(), P(0), P(6), [], [], open)!;
    expect(spot.x).toBeLessThan(0);
    expect(dist3(spot, P(6))).toBeGreaterThan(17);
  });

  it("stays out of the water and away from the other mobs", () => {
    const west = pickRetreat(flat((x) => x < -2), P(0), P(6), [], [], open)!;
    expect(west.x).toBeGreaterThanOrEqual(-2);
    const spot = pickRetreat(flat(), P(0), P(6), [P(-14, 8)], [], open)!;
    expect(dist3(spot, P(-14, 8))).toBeGreaterThan(10);
  });

  it("prefers cover, and the side the players are on", () => {
    const hidden = (_: P3, b: P3) => b.z < 5;
    expect(pickRetreat(flat(), P(0), P(6), [], [], hidden)!.z).toBeGreaterThanOrEqual(5);
    expect(pickRetreat(flat(), P(0), P(6), [], [P(-4, -14)], open)!.z).toBeLessThan(0);
  });

  it("finds nothing when there is water all round", () => {
    expect(pickRetreat(flat(() => true), P(0), P(6), [], [], open)).toBeNull();
  });
});
