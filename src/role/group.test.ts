import { describe, expect, it } from "vitest";
import { GroupTracker, SEEN_TTL_MS, clusterPlayers, leashDistance } from "./group.js";
import type { SeenPlayer } from "./types.js";

const at = (name: string, x: number, z = 0, y = 64): SeenPlayer => ({ name, pos: { x, y, z } });
const names = (g: SeenPlayer[]) => g.map((p) => p.name).sort();

describe("clusterPlayers", () => {
  it("links players through each other, and splits by height too", () => {
    const g = clusterPlayers([at("a", 0), at("c", 40), at("b", 20), at("far", 200), at("deep", 0, 0, -40)]);
    expect(g.map(names)).toEqual([["a", "b", "c"], ["far"], ["deep"]]);
  });
});

describe("GroupTracker", () => {
  const members = (t: GroupTracker, v: SeenPlayer[], partner: string | null = null, now = 0) => {
    const a = t.update(now, v, v.map((p) => p.name), partner);
    return a.kind === "group" ? names(a.members) : a.kind;
  };

  it("takes the biggest cluster, then the partner's, then the one it was with", () => {
    const t = new GroupTracker();
    expect(members(t, [at("a", 0), at("b", 100), at("c", 105)])).toEqual(["b", "c"]);
    expect(members(t, [at("a", 0), at("b", 100)], "a")).toEqual(["a"]);
    expect(members(t, [at("b", 100), at("a", 0)])).toEqual(["a"]); // sticky, whatever the order
  });

  it("goes lost when everyone is out of view, none when they log off or were never seen", () => {
    const t = new GroupTracker();
    expect(t.update(0, [], ["a"], null)).toEqual({ kind: "none" });
    t.update(1_000, [at("a", 50)], ["a"], null);
    expect(t.update(2_000, [], ["a"], null)).toEqual({ kind: "lost", name: "a", lastSeen: { x: 50, y: 64, z: 0 }, since: 2_000 });
    expect(t.update(5_000, [], ["a"], null)).toMatchObject({ kind: "lost", since: 2_000 });
    expect(t.update(1_001 + SEEN_TTL_MS, [], ["a"], null)).toEqual({ kind: "none" });
    t.update(1, [at("a", 50)], ["a"], null);
    expect(t.update(2, [], [], null)).toEqual({ kind: "none" });
  });

  it("looks for the group it was with, not whoever was glimpsed last", () => {
    const t = new GroupTracker();
    t.update(0, [at("a", 0), at("b", 5)], ["a", "b", "z"], null);
    t.update(100, [at("a", 0), at("b", 5), at("z", 300)], ["a", "b", "z"], null);
    expect(t.update(200, [], ["a", "b", "z"], null)).toMatchObject({ kind: "lost", name: "a" });
  });
});

describe("leashDistance", () => {
  it("is measured to the nearest member; infinite when lost, zero with nobody around", () => {
    const self = { x: 0, y: 64, z: 0 };
    expect(leashDistance(self, { kind: "group", members: [at("a", 30), at("b", -12)], centre: { x: 9, y: 64, z: 0 } })).toBe(12);
    expect(leashDistance(self, { kind: "lost", name: "a", lastSeen: self, since: 0 })).toBe(Infinity);
    expect(leashDistance(self, { kind: "none" })).toBe(0);
  });
});
