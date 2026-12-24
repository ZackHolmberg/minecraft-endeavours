import { describe, expect, it } from "vitest";
import type { Job } from "../jobs/types.js";
import { Progress, levelOf, perkText, playerNear, requestXp, teamXp, xpForLevel, type Levels } from "./progress.js";

const MIN = 60_000;
const job = (over: Partial<Job> = {}): Job => ({ status: "done", requestedBy: "Alex", kind: "achieve", startedAt: 0, endedAt: 5 * MIN, ...over }) as Job;

describe("levels", () => {
  it("gets steeper: 30 XP to level 2, 1350 to level 10, and stops there", () => {
    expect([1, 2, 3, 10].map(xpForLevel)).toEqual([0, 30, 90, 1350]);
    expect([0, 29.9, 30, 89, 90, 1349, 1350, 99_999].map(levelOf)).toEqual([1, 1, 2, 2, 3, 9, 10, 10]);
  });
  it("says what a level gives", () => {
    expect(perkText("miner", 3)).toBe("15% chance of double ore drops");
    expect(perkText("survivalist", 1)).toBe("5% chance of double drops from mobs");
    expect(perkText("survivalist", 4)).toBe("20% chance of double drops from mobs, 10.5 hearts instead of 10");
  });
});

describe("XP", () => {
  it("rewards a finished request by the time it took, within limits", () => {
    expect(requestXp(job(), 0)).toBe(10);
    expect(requestXp(job({ endedAt: 1000 }), 0)).toBe(2);
    expect(requestXp(job({ endedAt: 60 * MIN }), 0)).toBe(20);
  });
  it("gives nothing for what failed, nobody asked for, or isn't work", () => {
    for (const over of [{ status: "failed" }, { status: "cancelled" }, { requestedBy: null }, { chore: { label: "x" } }, { kind: "follow" }, { kind: "build", build: { holdMode: "sleep" } }] as Array<Partial<Job>>) expect(requestXp(job(over), 0)).toBe(0);
  });
  it("counts role work only for the time a player was near, also when it was called off", () => {
    expect(teamXp("mine", "done", 3 * MIN)).toBe(3);
    expect(teamXp("mine", "cancelled", 3 * MIN)).toBe(3);
    expect(teamXp("mine", "failed", 3 * MIN)).toBe(0);
    expect(teamXp("mine", "done", 0)).toBe(0);
    expect(teamXp("wander", "done", 3 * MIN)).toBe(0);
  });
  it("near is 64 blocks", () => {
    const at = (x: number) => ({ self: { x: 0, y: 64, z: 0 }, visible: [{ name: "Alex", pos: { x, y: 64, z: 0 } }] });
    expect([playerNear(at(64)), playerNear(at(65)), playerNear({ ...at(1), visible: [] })]).toEqual([true, false, false]);
  });
});

describe("Progress", () => {
  it("keeps roles apart, reports a level once, and survives a restart", () => {
    let disk: { xp: Levels } | null = null;
    const make = () => new Progress(() => disk, (s) => { disk = structuredClone(s); });
    const p = make();
    expect(p.add("miner", 29)).toBeNull();
    expect(p.add("miner", 1)).toBe(2);
    expect(p.add("miner", 1)).toBeNull();
    expect([p.level("miner"), p.level("farmer")]).toEqual([2, 1]);
    expect(make().total("miner")).toBe(31);
  });
  it("ignores a damaged file and pointless amounts", () => {
    const p = new Progress(() => ({ xp: { miner: "lots", farmer: -5, cook: 9 } }), () => { throw new Error("nothing to save"); });
    expect([p.total("miner"), p.total("farmer")]).toEqual([0, 0]);
    expect(p.add("miner", 0)).toBeNull();
    expect(p.add("miner", NaN)).toBeNull();
  });
});
