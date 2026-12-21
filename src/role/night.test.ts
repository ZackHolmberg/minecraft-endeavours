import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import { isIndoors, roomSpot, type RoomAt } from "./indoors.js";
import { surplus, updateGained } from "./tidy.js";

/** A 7x7 plank hut (5x5 inside) around 0,64,0 on grass, with a door at x=3, z=0. `door` = its block, null for an opening. */
const hut = (door: string | null = "oak_door", roof = true): RoomAt => (p) => {
  const b = (name: string) => ({ name, boundingBox: name === "air" ? "empty" : "block" });
  if (p.y < 64) return b("grass_block");
  const ax = Math.abs(p.x);
  const az = Math.abs(p.z);
  if (p.y === 67 && ax <= 3 && az <= 3) return b(roof ? "oak_planks" : "air");
  if (p.y > 66 || Math.max(ax, az) !== 3) return b("air");
  return p.x === 3 && p.z === 0 && p.y < 66 ? b(door ?? "air") : b("oak_planks");
};
const mid = { x: 0.5, y: 64, z: 0.5 };

describe("isIndoors", () => {
  it("a closed hut is, a courtyard and the open are not", () => {
    expect(isIndoors(hut(), mid)).toBe(true);
    expect(isIndoors(hut("oak_door", false), mid)).toBe(false);
    expect(isIndoors(hut(), { x: 9, y: 64, z: 0 })).toBe(false);
  });
  it("under a lone roof is not", () => {
    const awning: RoomAt = (p) => ({ name: p.y < 64 ? "dirt" : p.y === 67 && Math.max(Math.abs(p.x), Math.abs(p.z)) <= 1 ? "oak_planks" : "air", boundingBox: p.y < 64 || (p.y === 67 && Math.max(Math.abs(p.x), Math.abs(p.z)) <= 1) ? "block" : "empty" });
    expect(isIndoors(awning, mid)).toBe(false);
  });
});

describe("roomSpot", () => {
  it("in the room, off the player's toes and out of the doorway", () => {
    const s = roomSpot(hut(), mid, [])!;
    expect(Math.max(Math.abs(s.x), Math.abs(s.z))).toBeLessThanOrEqual(2);
    expect(s.equals(new Vec3(2, 64, 0))).toBe(false);
    expect(Math.hypot(s.x, s.z)).toBeGreaterThanOrEqual(1);
  });
});

describe("tidying", () => {
  it("does nothing while there is room; drops outgrown tools", () => {
    const inv = { granite: 64, wooden_pickaxe: 1, stone_pickaxe: 1, diamond: 3 };
    expect(surplus(inv, inv, 20)).toEqual([]);
    expect(surplus(inv, inv, 3)).toEqual([{ item: "granite", count: 64 }, { item: "wooden_pickaxe", count: 1 }]);
    expect(surplus(inv, {}, 3)).toEqual([]);
  });
  it("tracks what chores brought in, never more than is left", () => {
    const g: Record<string, number> = {};
    updateGained(g, { dirt: 5 }, { dirt: 9, granite: 4 });
    expect(g).toEqual({ dirt: 4, granite: 4 });
    updateGained(g, null, { dirt: 2 });
    expect(g).toEqual({ dirt: 2 });
  });
});
