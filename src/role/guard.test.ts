import { describe, expect, it } from "vitest";
import { ENGAGE_RADIUS, HURT_MEMORY_MS, HurtLog, IgnoreList, chaseOver, decideGuard, type GuardView, type MobInfo } from "./guard.js";

const P = (x: number, z = 0, y = 64) => ({ x, y, z });
const mob = (name: string, x: number, over: Partial<MobInfo> = {}): MobInfo => ({ id: x, name, hostile: true, pos: P(x), kept: false, seen: true, ...over });
const view = (mobs: MobInfo[], over: Partial<GuardView> = {}): GuardView => ({ now: 100_000, self: P(0), health: 20, members: [{ name: "Alex", pos: P(6) }], mobs, hurts: [], daytime: false, ...over });

describe("decideGuard", () => {
  it("fights a hostile near a player or near itself, not one that is near neither", () => {
    expect(decideGuard(view([mob("zombie", 10)]))).toMatchObject({ kind: "fight", protect: "Alex" });
    expect(decideGuard(view([mob("zombie", 5)], { members: [] }))).toMatchObject({ kind: "fight", protect: null });
    expect(decideGuard(view([mob("zombie", -11)]))).toBeNull(); // 17 from Alex, 11 from the bot
  });

  it("is gated on its own distance, even when the mob is hitting a player", () => {
    const far = view([mob("zombie", 30)], { members: [{ name: "Alex", pos: P(29) }], hurts: [{ attackerId: 30, victim: "Alex", at: 100_000 }] });
    expect(decideGuard(far)).toBeNull();
    expect(decideGuard(view([mob("zombie", ENGAGE_RADIUS + 0.5)], { members: [{ name: "Alex", pos: P(12) }] }))).toBeNull();
  });

  it("goes for the mob that hurt a player over a nearer one", () => {
    const hurts = [{ attackerId: 11, victim: "Alex", at: 99_000 }];
    expect(decideGuard(view([mob("zombie", 2), mob("skeleton", 11)], { hurts }))).toMatchObject({ mob: { name: "skeleton" } });
    expect(decideGuard(view([mob("zombie", 2), mob("skeleton", 11)], { hurts: [{ ...hurts[0]!, at: 100_000 - HURT_MEMORY_MS - 1 }] }))).toMatchObject({ mob: { name: "zombie" } });
  });

  it("never picks passive, neutral, kept or unseen mobs", () => {
    const calm = [
      mob("wolf", 3, { hostile: false }), mob("villager", 3, { hostile: false }), mob("iron_golem", 3, { hostile: false }),
      mob("enderman", 3), mob("zombified_piglin", 3), mob("strider", 3), mob("end_crystal", 3),
      mob("zombie", 3, { kept: true }), mob("zombie", 3, { seen: false }),
    ];
    for (const m of calm) expect(decideGuard(view([m])), m.name).toBeNull();
    expect(decideGuard(view([mob("spider", 3)], { daytime: true }))).toBeNull();
    expect(decideGuard(view([mob("spider", 3)]))).not.toBeNull();
    // an enderman that hit somebody is not minding its own business
    expect(decideGuard(view([mob("enderman", 3)], { hurts: [{ attackerId: 3, victim: "Alex", at: 100_000 }] }))).toMatchObject({ kind: "fight" });
  });

  it("keeps away from a warden, and from everything at low health", () => {
    expect(decideGuard(view([mob("zombie", 2), mob("warden", 10)]))).toMatchObject({ kind: "flee", mob: { name: "warden" } });
    expect(decideGuard(view([mob("zombie", 2)], { health: 6 }))).toMatchObject({ kind: "flee" });
  });

  it("leaves fliers alone until they are in reach, and drops a mob it gave up on unless it hurts someone", () => {
    expect(decideGuard(view([mob("phantom", 8)]))).toBeNull();
    expect(decideGuard(view([mob("phantom", 3)]))).not.toBeNull();
    const ignore = () => true;
    expect(decideGuard(view([mob("zombie", 5)], { ignore }))).toBeNull();
    expect(decideGuard(view([mob("zombie", 5)], { ignore, hurts: [{ attackerId: 5, victim: "Alex", at: 100_000 }] }))).not.toBeNull();
  });
});

describe("guard bookkeeping", () => {
  it("breaks off a chase by distance or by time without a blow", () => {
    expect(chaseOver(P(11), P(0), 0)).toBe(false);
    expect(chaseOver(P(13), P(0), 0)).toBe(true);
    expect(chaseOver(P(2), P(0), 10_001)).toBe(true);
    expect(chaseOver(P(20), P(0), 0, 28)).toBe(false);
  });
  it("forgets old hurts and expired ignores", () => {
    const log = new HurtLog();
    log.note({ attackerId: 1, victim: "Alex", at: 0 });
    log.note({ attackerId: 2, victim: "Alex", at: 3_000 });
    expect(log.recent(4_000)).toHaveLength(2);
    expect(log.recent(6_000).map((h) => h.attackerId)).toEqual([2]);
    const ig = new IgnoreList();
    ig.add(1, 100);
    expect([ig.has(1, 99), ig.has(1, 100), ig.has(2, 0)]).toEqual([true, false, false]);
  });
});
