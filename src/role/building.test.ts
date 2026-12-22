import { describe, expect, it } from "vitest";
import { BUILDING_MIN_BLOCKS, BUILDING_WINDOW_MS, BuildWatch } from "./building.js";

const alex = [{ pos: { x: 0, y: 64, z: 0 } }];
const at = (x: number) => ({ x, y: 64, z: 0 });

describe("BuildWatch", () => {
  it("takes a run of building blocks put down next to a player for building", () => {
    const w = new BuildWatch();
    for (let i = 0; i < BUILDING_MIN_BLOCKS - 1; i++) w.note("air", "oak_planks", at(2), alex, i * 1000);
    expect(w.building(10_000)).toBe(false);
    w.note("air", "glass", at(3), alex, 10_000);
    expect(w.building(10_000)).toBe(true);
    expect(w.building(BUILDING_WINDOW_MS + 1)).toBe(false);
  });

  it("ignores blocks far from everyone, natural ones, and blocks that only changed", () => {
    const w = new BuildWatch();
    for (let i = 0; i < 20; i++) {
      w.note("air", "oak_planks", at(12), alex, i);
      w.note("air", "grass_block", at(2), alex, i);
      w.note("oak_door", "oak_planks", at(2), alex, i);
    }
    expect(w.building(20)).toBe(false);
  });

  it("remembers the players' own chests", () => {
    const w = new BuildWatch();
    w.note("air", "chest", at(2), alex, 0);
    w.note("air", "chest", at(20), alex, 0);
    expect([...w.ownChests]).toEqual(["2,64,0"]);
  });
});
