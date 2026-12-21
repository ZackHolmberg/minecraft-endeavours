import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import { mineGoal } from "./world.js";

/** A world whose raycast hits nothing: what a ray aimed at a plant sees. */
const emptyWorld = { raycast: () => null } as never;

describe("mineGoal: where to stand to dig a block", () => {
  it("a plant without a collision shape is reachable from close by (a ray never hits it)", () => {
    const goal = mineGoal({ position: new Vec3(10, 64, 10), shapes: [] }, emptyWorld);
    expect(goal.isEnd(new Vec3(11, 64, 10) as never)).toBe(true);
    expect(goal.isEnd(new Vec3(13, 64, 10) as never)).toBe(true); // no headroom any closer (low branches)
    expect(goal.isEnd(new Vec3(15, 64, 10) as never)).toBe(false);
  });

  it("a solid block still needs a visible face", () => {
    const goal = mineGoal({ position: new Vec3(10, 64, 10), shapes: [[0, 0, 0, 1, 1, 1]] }, emptyWorld);
    expect(goal.isEnd(new Vec3(12, 64, 10) as never)).toBe(false);
  });
});
