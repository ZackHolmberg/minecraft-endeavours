import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { bodyClearAt, findHoverSpotNear, findPlaceHoverSpot, findStandSpotNear } from "./flight.js";

/** Flat ground at y=63, a 20x12 wall at z=8 (x -10..9, y 64..75): the live pixel-art wall. */
function wallWorld(pos: Vec3): Bot {
  const solid = (x: number, y: number, z: number): boolean => y <= 63 || (z === 8 && x >= -10 && x <= 9 && y >= 64 && y <= 75);
  return {
    entity: { position: pos },
    blockAt: (p: Vec3) => ({ name: solid(p.x, p.y, p.z) ? "light_gray_concrete" : "air", position: p, boundingBox: solid(p.x, p.y, p.z) ? "block" : "empty" }),
  } as unknown as Bot;
}

describe("creative hover spots (live: a high wall the bot only tried to walk to)", () => {
  const bot = wallWorld(new Vec3(0.5, 64, 2.5));

  it("a point in the air beside the wall has no landing spot, but a hover spot", () => {
    const dest = new Vec3(0, 70, 7);
    expect(findStandSpotNear(bot, dest, 1)).toBeNull();
    const spot = findHoverSpotNear(bot, dest, 1);
    expect(spot).not.toBeNull();
    expect(bodyClearAt(bot, spot!)).toBe(true);
    expect(spot!.distanceTo(dest)).toBeLessThanOrEqual(2.5);
  });

  it("a block high up the wall gets a hover spot in reach (the dig path reuses the place finder)", () => {
    const block = new Vec3(3, 74, 8);
    const spot = findPlaceHoverSpot(bot, block, block);
    expect(spot).not.toBeNull();
    expect(spot!.offset(0, 1.62, 0).distanceTo(block.offset(0.5, 0.5, 0.5))).toBeLessThanOrEqual(4.5);
    expect(bodyClearAt(bot, spot!)).toBe(true);
  });
});
