import { describe, expect, it } from "vitest";
import { FORGET_MOBS_MS, describeFinding, findingsFrom, pickFinding, type SeenBlock } from "./noticer.js";

const B = (name: string, x: number, y = 64, z = 0): SeenBlock => ({ name, pos: { x, y, z } });
const alex = [{ name: "Alex", pos: { x: 0, y: 64, z: 0 } }];
const kinds = (b: SeenBlock[], mobs: SeenBlock[] = []) => findingsFrom(b, mobs).map((f) => f.kind);

describe("findingsFrom", () => {
  it("one finding per vein, with the number of ore blocks", () => {
    const f = findingsFrom([B("diamond_ore", 10), B("deepslate_diamond_ore", 11), B("diamond_ore", 12), B("diamond_ore", 90)], []);
    expect(f.map((x) => x.what)).toEqual(["3 diamond_ore", "1 diamond_ore"]);
  });
  it("tells structures apart, and a lone rail, web or bell is nothing", () => {
    expect(kinds([B("spawner", 5), B("mossy_cobblestone", 6)])).toEqual(["dungeon"]);
    expect(kinds([B("spawner", 5), B("cobweb", 6), B("cobweb", 7), B("cobweb", 8)])).toEqual(["mineshaft"]);
    expect(kinds([B("rail", 1), B("rail", 2), B("cobweb", 3), B("bell", 9), B("mossy_cobblestone", 4)])).toEqual([]);
    expect(kinds([B("bell", 9)], [B("villager", 8), B("villager", 12)])).toEqual(["village"]);
    expect(kinds([], [B("pillager", 8)])).toEqual([]);
    expect(kinds([], [B("pillager", 8), B("pillager", 9)])).toEqual(["patrol"]);
  });
});

describe("pickFinding", () => {
  const found = findingsFrom([B("diamond_ore", 10), B("crying_obsidian", 30)], [B("wandering_trader", 38)]);
  it("best first, and each only once", () => {
    const first = pickFinding(found, [], alex, false, 0)!;
    expect(first.kind).toBe("diamond");
    const known = [{ kind: "diamond", pos: { x: 12, y: 62, z: 1 }, at: 0 }];
    expect(pickFinding(found, known, alex, false, 0)!.kind).toBe("ruined_portal");
    expect(pickFinding(found, [...known, { kind: "ruined_portal", pos: { x: 60, y: 64, z: 0 }, at: 0 }], alex, false, 0)).toBeNull(); // a trader that far off isn't worth it
  });
  it("a mob is news again later, a place is not", () => {
    const witch = findingsFrom([], [B("witch", 8)]);
    const known = [{ kind: "witch", pos: { x: 8, y: 64, z: 0 }, at: 0 }];
    expect(pickFinding(witch, known, alex, false, FORGET_MOBS_MS)).toBeNull();
    expect(pickFinding(witch, known, alex, false, FORGET_MOBS_MS + 1)).not.toBeNull();
  });
  it("says where it is from the nearest player", () => {
    const f = findingsFrom([B("diamond_ore", 12, 58)], [])[0]!;
    expect(describeFinding(f, [...alex, { name: "Bo", pos: { x: 100, y: 64, z: 0 } }])).toBe("[noticed] 1 diamond_ore ~12 blocks east of Alex, 6 below (12, 58, 0)");
    expect(describeFinding({ kind: "lava", what: "lava right next to Alex", pos: { x: 1, y: 64, z: 0 } }, alex)).toBe("[noticed] lava right next to Alex (1, 64, 0)");
  });
});
