/** A role tied to a place, run by the RoleController with nobody online (the survivalist would only wait). */
import { describe, expect, it } from "vitest";
import type { Job } from "../jobs/types.js";
import { JOIN_GRACE_MS, RESUME_GRACE_MS, RoleController, type ChoreRunner } from "./controller.js";
import type { RolePolicy } from "./policy.js";
import type { Chore, P3, RoleObs } from "./types.js";

const FAR: P3 = { x: 400, y: 64, z: 0 };
const OBS: RoleObs = { self: { x: 0, y: 64, z: 0 }, health: 20, food: 20, visible: [], online: [], partner: null, inventory: {}, freeSlots: 20, foodHeld: 4, foodOnGround: null, inBed: [], shelter: null, sleeping: false, creative: false };

function rig(chore: Partial<Chore> = {}) {
  const h = { now: 1_000_000, requested: false, started: [] as string[], cancels: [] as string[], notes: [] as string[], spots: [] as Array<P3 | null>, better: null as Chore | null, end: null as null | ((s: Job["status"]) => Promise<void>) };
  const policy: RolePolicy = {
    name: "miner", guardsPlayers: false, notices: false,
    view: ({ now, obs, lastTalkAt }) => ({ now, obs, anchor: { kind: "site", at: FAR }, lastTalkAt, askedForFood: false, awaitingFood: false, surplus: [] }),
    notes: () => [], idleNotes: () => [],
    select: (v, book) => (book.ready("dig", v.now) ? { kind: "mine", key: "dig", label: "mining", backoff: [1000, 4000], ...chore } : null),
    preempt: () => h.better,
    idleText: () => "resting",
    place: () => "your home is at 400, 64, 0",
    ended: (_c, job) => (job.status === "failed" ? { event: "stuck", text: "[role] stuck" } : null),
    work: () => ({ maxMs: 1, run: async () => ({ ok: true, detail: "" }) }),
    start: (at) => void h.spots.push(at),
  };
  const runner: ChoreRunner = {
    isRunning: () => h.end !== null, isChoreRunning: () => h.end !== null, hasRequestedJob: () => h.requested,
    startChore: async (label) => {
      h.started.push(label);
      const ended = new Promise<Job>((resolve) => {
        h.end = async (status) => {
          h.end = null;
          resolve({ status, failure: status === "failed" ? { kind: "unreachable", detail: "x" } : null } as Job);
          await new Promise((r) => setTimeout(r, 0));
        };
      });
      return { ok: true, ended };
    },
    cancel: async (why) => {
      h.cancels.push(why);
      await h.end?.("cancelled");
    },
  };
  const ctl = new RoleController({
    username: "Steve", runner, policies: [policy], observe: () => OBS, agentBusy: () => false, toolRunning: () => false, threat: () => null, lastTalkAt: () => 0,
    work: () => { throw new Error("the policy brings its own work"); },
    notify: (t) => h.notes.push(t), record: () => {}, load: () => ({ role: "miner", since: 0 }), save: () => {}, now: () => h.now,
  });
  const tick = async (ms = 0): Promise<void> => { h.now += ms; await ctl.tick(); };
  return { h, ctl, tick };
}

describe("a role tied to a place", () => {
  it("works with nobody online, however far from its place it is", async () => {
    const { h, ctl, tick } = rig();
    await tick();
    await tick(JOIN_GRACE_MS);
    expect(h.started).toEqual(["mining"]);
    await tick(60_000);
    expect(h.cancels).toEqual([]); // no leash
    expect(ctl.status()).toBe("mining (your home is at 400, 64, 0)");
  });
  it("drops a chore for something better, and not because of its own backoff rules", async () => {
    const { h, tick } = rig();
    await tick();
    await tick(JOIN_GRACE_MS);
    h.better = { kind: "home", key: "home", label: "going home" };
    await tick(500);
    expect(h.cancels).toEqual(["going home"]);
  });
  it("backs off as the chore says, and tells what its policy wants told", async () => {
    const { h, tick } = rig();
    await tick();
    await tick(JOIN_GRACE_MS);
    await h.end!("failed");
    expect(h.notes).toEqual(["[role] stuck"]);
    await tick(900);
    expect(h.started).toHaveLength(1);
    await tick(200);
    expect(h.started).toHaveLength(2);
  });
  it("rests a chore that went well when it asks for that", async () => {
    const { h, tick } = rig({ restMs: 5_000 });
    await tick();
    await tick(JOIN_GRACE_MS);
    await h.end!("done");
    await tick(4_000);
    expect(h.started).toHaveLength(1);
    await tick(2_000);
    expect(h.started).toHaveLength(2);
  });
  it("a new spot stops what it was doing for the old one; requests still come first", async () => {
    const { h, ctl, tick } = rig();
    await tick();
    await tick(JOIN_GRACE_MS);
    await ctl.setRole("miner", FAR);
    expect(h.spots).toEqual([FAR]);
    expect(h.cancels).toHaveLength(1);
    h.requested = true;
    await tick(1_000);
    expect(h.started).toHaveLength(1);
    h.requested = false;
    await tick(RESUME_GRACE_MS + 1);
    await tick(RESUME_GRACE_MS + 1);
    expect(h.started).toHaveLength(2);
  });
});
