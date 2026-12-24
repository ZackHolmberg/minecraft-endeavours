import { describe, expect, it } from "vitest";
import type { Job } from "../jobs/types.js";
import type { TelemetryInput } from "../observability/telemetry.js";
import { FOOD_WAIT_MS, GATHER_BACKOFF_MS, choreBackoffMs } from "./chores.js";
import { HUNGRY_EVENT_GAP_MS, JOIN_GRACE_MS, LOST_EVENT_AFTER_MS, RESUME_GRACE_MS, RoleController, STOP_STAND_DOWN_MS, WANDER_REST_MS, type ChoreRunner, type RoleState } from "./controller.js";
import { Progress } from "./progress.js";
import type { Chore, RoleObs } from "./types.js";

/** Nothing left to gather: these tests are about the loop, not the needs. */
const KITTED = { shield: 1, iron_pickaxe: 1, iron_sword: 1, stone_axe: 1, iron_chestplate: 1, iron_leggings: 1, iron_helmet: 1, iron_boots: 1, cobblestone: 64, oak_log: 16, dirt: 32 };

/** A controller over a fake runner whose chores end when the test says so. */
function rig(over: Partial<RoleObs> = {}, saved: RoleState | null = { role: "survivalist", since: 0 }) {
  const h = {
    now: 1_000_000,
    obs: { self: { x: 0, y: 64, z: 0 }, health: 20, food: 20, visible: [{ name: "Alex", pos: { x: 5, y: 64, z: 0 } }], online: ["Alex"], partner: null, inventory: KITTED, freeSlots: 20, foodHeld: 4, foodOnGround: null, inBed: [], shelter: null, sleeping: false, creative: false, ...over } as RoleObs | null,
    busy: false,
    tool: false,
    sight: null as string | null,
    threat: null as null | { label: string; urgent: boolean },
    requested: false,
    lastTalk: 0,
    started: [] as string[],
    chores: [] as Chore[],
    cancels: [] as string[],
    notes: [] as string[],
    events: [] as TelemetryInput[],
    saves: [] as RoleState[],
    progress: new Progress(() => null, () => {}),
    synced: 0,
    end: null as null | ((status: Job["status"]) => Promise<void>),
    ctl: null as never as RoleController,
    settled: true,
    async tick(ms = 0) {
      if (h.settled && h.ctl.role()) {
        // past the join grace unless a test is about it
        const { obs } = h;
        h.settled = false;
        h.obs = obs && { ...obs, creative: true };
        h.now -= JOIN_GRACE_MS;
        await h.ctl.tick();
        h.obs = obs;
        h.now += JOIN_GRACE_MS;
      }
      h.now += ms;
      await h.ctl.tick();
    },
  };
  const runner: ChoreRunner = {
    isRunning: () => h.requested || h.end !== null,
    isChoreRunning: () => h.end !== null,
    hasRequestedJob: () => h.requested,
    startChore: async (label) => {
      if (h.requested || h.end) return { ok: false, message: "busy" };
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
    cancel: async (reason) => {
      h.cancels.push(reason);
      await h.end?.("cancelled");
    },
  };
  h.ctl = new RoleController({
    username: "Steve",
    runner,
    observe: () => h.obs,
    agentBusy: () => h.busy || h.tool,
    toolRunning: () => h.tool,
    threat: () => h.threat,
    notice: async () => h.sight,
    lastTalkAt: () => h.lastTalk,
    work: (c) => {
      h.chores.push(c);
      return { maxMs: 1, run: async () => ({ ok: true, detail: "" }) };
    },
    notify: (t) => h.notes.push(t),
    record: (e) => h.events.push(e),
    load: () => saved,
    progress: h.progress,
    perksChanged: () => void h.synced++,
    perksActive: () => true,
    save: (s) => h.saves.push(s),
    now: () => h.now,
    rand: () => 0,
  });
  return h;
}

describe("RoleController", () => {
  it("lets the world load before judging it", async () => {
    const h = rig();
    h.settled = false;
    await h.ctl.tick();
    expect(h.started).toEqual([]);
    h.now += JOIN_GRACE_MS;
    await h.ctl.tick();
    expect(h.started).toHaveLength(1);
  });

  it("does nothing without a role, and remembers one across a restart", async () => {
    const off = rig({}, null);
    await off.tick();
    expect(off.started).toEqual([]);
    expect(off.ctl.status()).toBeNull();
    await off.ctl.setRole("survivalist");
    expect(off.saves.at(-1)).toMatchObject({ role: "survivalist" });
    await off.tick();
    expect(off.started).toEqual(["wandering near the group"]);
    expect(rig().ctl.role()).toBe("survivalist");
  });

  it("wanders, rests, wanders again", async () => {
    const h = rig();
    await h.tick();
    expect(h.ctl.status()).toBe("wandering near the group");
    await h.end!("done");
    await h.tick(WANDER_REST_MS[0] - 1);
    expect(h.started).toHaveLength(1);
    await h.tick(1);
    expect(h.started).toHaveLength(2);
  });

  it("goes back when idle beyond the soft radius, and drops a chore beyond the hard one", async () => {
    const h = rig();
    await h.tick();
    h.obs!.visible = [{ name: "Alex", pos: { x: 45, y: 64, z: 0 } }];
    await h.tick();
    expect(h.cancels).toEqual([]); // between the two radii a running chore may finish
    h.obs!.visible = [{ name: "Alex", pos: { x: 60, y: 64, z: 0 } }];
    await h.tick();
    expect(h.cancels).toEqual(["the group moved away"]);
    await h.tick();
    expect(h.started.at(-1)).toBe("heading back to the group");
    await h.tick();
    expect(h.cancels).toHaveLength(1); // the walk back is not itself dropped for being far away
  });

  it("looks for a group that went out of view, and tells the model once", async () => {
    const h = rig();
    h.lastTalk = h.now; // no wandering
    await h.tick();
    h.obs!.visible = [];
    await h.tick();
    expect(h.started).toEqual(["looking for Alex"]);
    await h.end!("failed");
    await h.tick(LOST_EVENT_AFTER_MS - 1);
    expect(h.notes).toEqual([]);
    await h.tick(1);
    await h.tick(1_000);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toMatch(/^\[role\] lost the group: Alex/);
  });

  it("waits for requested jobs and Haiku tasks, with a moment to settle", async () => {
    const h = rig();
    h.busy = true;
    await h.tick();
    h.busy = false;
    h.requested = true;
    await h.tick();
    h.requested = false;
    await h.tick(RESUME_GRACE_MS - 1);
    expect(h.started).toEqual([]);
    await h.tick(1);
    expect(h.started).toHaveLength(1);
  });

  it("a message being answered does not interrupt the chore that is running", async () => {
    const h = rig();
    await h.tick();
    h.busy = true;
    await h.tick();
    expect(h.cancels).toEqual([]);
  });

  it("does not wander off mid-conversation", async () => {
    const h = rig();
    h.lastTalk = h.now;
    await h.tick(44_000);
    expect(h.started).toEqual([]);
    await h.tick(2_000);
    expect(h.started).toHaveLength(1);
  });

  it("stop stands it down for a while; setting the role again resumes at once", async () => {
    const h = rig();
    await h.tick();
    h.ctl.noteStop();
    expect(h.cancels).toEqual(["stopped"]);
    await new Promise((r) => setTimeout(r, 0));
    await h.tick(STOP_STAND_DOWN_MS - 1);
    expect(h.started).toHaveLength(1);
    await h.ctl.setRole("survivalist");
    await h.tick();
    expect(h.started).toHaveLength(2);
  });

  it("switching the role off cancels the chore", async () => {
    const h = rig();
    await h.tick();
    await h.ctl.setRole(null);
    expect(h.cancels).toEqual(["role switched off"]);
    await h.tick();
    expect(h.started).toHaveLength(1);
  });

  it("backs off a chore that keeps failing, but not one that was interrupted", async () => {
    const h = rig();
    await h.tick();
    await h.end!("cancelled");
    await h.tick();
    expect(h.started).toHaveLength(2);
    await h.end!("failed");
    await h.tick(choreBackoffMs(1) - 1);
    expect(h.started).toHaveLength(2);
    await h.tick(1);
    expect(h.started).toHaveLength(3);
    await h.end!("failed");
    await h.tick(choreBackoffMs(1));
    expect(h.started).toHaveLength(3);
  });

  it("pauses in creative, asleep, dead, or with nobody around", async () => {
    for (const over of [{ creative: true }, { sleeping: true }, { visible: [], online: [] }]) {
      const h = rig(over);
      await h.tick();
      expect(h.started).toEqual([]);
    }
    const dead = rig();
    dead.obs = null;
    await dead.tick();
    expect(dead.started).toEqual([]);
  });

  it("item chores come before wandering, with a breather, and back off when there is no source", async () => {
    const h = rig({ inventory: { oak_log: 16, dirt: 32 } });
    await h.tick();
    expect(h.started).toEqual(["making stone tools"]);
    await h.end!("failed");
    await h.tick(1_000);
    expect(h.started.at(-1)).toBe("wandering near the group");
    await h.end!("done");
    await h.tick(GATHER_BACKOFF_MS - 2_000);
    expect(h.started.at(-1)).toBe("wandering near the group");
    await h.end!("done");
    await h.tick(1_000);
    expect(h.started.at(-1)).toBe("making stone tools");
  });

  it("asks for food once it has looked and found none, then picks up what is tossed over", async () => {
    const h = rig({ food: 6, foodHeld: 0, inventory: {} });
    await h.tick();
    expect(h.started).toEqual(["looking for something to eat"]);
    expect(h.notes).toEqual([]);
    await h.end!("failed");
    await h.tick(1_000);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toMatch(/^\[role\] hungry: food 6\/20/);
    await h.tick(5_000);
    expect(h.started).toHaveLength(1); // waits for an answer instead of wandering off
    await h.tick(FOOD_WAIT_MS);
    expect(h.started.at(-1)).toBe("making stone tools");
    h.obs!.foodOnGround = { x: 3, y: 64, z: 0 };
    h.lastTalk = h.now; // "here you go"
    await h.tick(1_000);
    expect(h.cancels).toEqual(["picking up some food"]); // the chore can wait, the bread can't
    await h.tick(1_000);
    expect(h.started.at(-1)).toBe("picking up some food");
    await h.end!("done");
    h.obs!.foodOnGround = null;
    await h.tick(HUNGRY_EVENT_GAP_MS - 60_000);
    expect(h.notes).toHaveLength(1);
  });

  it("rests while badly hurt and healing, but still looks for food when it can't heal", async () => {
    const h = rig({ health: 7, inventory: {} });
    await h.tick();
    expect(h.started).toEqual([]);
    expect(h.ctl.status()).toMatch(/resting/);
    h.obs = { ...h.obs!, food: 9, foodHeld: 0 };
    await h.tick(1_000);
    expect(h.started).toEqual(["looking for something to eat"]);
  });

  it("passes on what it notices, but not mid-fight or while a message is being answered", async () => {
    const h = rig();
    h.sight = "[noticed] 2 diamond_ore ~6 blocks east of Alex (6, 63, 0)";
    h.busy = true;
    await h.tick();
    h.busy = false;
    h.threat = { label: "fighting a zombie", urgent: true };
    await h.tick();
    await h.tick(10_000);
    expect(h.notes).toEqual([]);
    h.threat = null;
    await h.end!("done");
    await h.tick(10_000);
    expect(h.notes).toEqual(["[noticed] 2 diamond_ore ~6 blocks east of Alex (6, 63, 0)"]);
  });

  it("drops a chore to go to bed when the players do, and to go in with them at night", async () => {
    const h = rig({ inventory: {} });
    await h.tick();
    expect(h.started).toEqual(["making stone tools"]);
    h.obs!.inBed = ["Alex"];
    await h.tick(500);
    await h.tick(500);
    expect(h.cancels).toEqual(["sleeping while the others sleep"]);
    expect(h.started.at(-1)).toBe("sleeping while the others sleep");
    await h.end!("failed"); // no free bed
    h.obs!.shelter = "go_in";
    await h.tick(500);
    expect(h.started.at(-1)).toBe("staying inside with the group for the night");
    await h.end!("done");
    h.obs!.shelter = "in";
    h.obs!.inBed = [];
    const n = h.started.length;
    await h.tick(60_000);
    expect(h.started).toHaveLength(n);
    expect(h.ctl.status()).toBe("inside with the group for the night");
  });

  it("throws out only surplus from its own chores", async () => {
    const h = rig({ inventory: { ...KITTED, cobblestone: 30, granite: 5 }, freeSlots: 5 });
    await h.tick();
    expect(h.started).toEqual(["gathering cobblestone"]);
    h.obs!.inventory = { ...KITTED, cobblestone: 100, granite: 12 };
    await h.end!("done");
    await h.tick(1_000);
    expect(h.started.at(-1)).toBe("throwing out some junk");
    expect(h.chores.at(-1)!.drops).toEqual([{ item: "cobblestone", count: 36 }, { item: "granite", count: 7 }]);
  });

  it("food on the ground is left alone unless it asked for some", async () => {
    const h = rig({ foodOnGround: { x: 3, y: 64, z: 0 } });
    await h.tick();
    expect(h.started).toEqual(["wandering near the group"]);
  });

  it("hungry: food first; otherwise tools first, then food and cooking", async () => {
    const first = async (over: Partial<RoleObs>) => {
      const h = rig(over);
      await h.tick();
      return h.started[0];
    };
    expect(await first({ inventory: {}, food: 12, foodHeld: 0 })).toBe("looking for something to eat");
    expect(await first({ inventory: {}, food: 13, foodHeld: 0 })).toBe("making stone tools");
    expect(await first({ foodHeld: 0 })).toBe("looking for something to eat");
    expect(await first({ inventory: { ...KITTED, beef: 3 }, foodHeld: 3 })).toBe("cooking some meat");
  });

  it("a threat pre-empts the chore at once, even while a message is being answered", async () => {
    const h = rig();
    await h.tick();
    h.busy = true;
    h.threat = { label: "fighting a zombie", urgent: false };
    await h.tick();
    expect(h.cancels).toEqual(["fighting a zombie"]);
    expect(h.started).toEqual(["wandering near the group", "fighting a zombie"]);
    await h.tick();
    expect(h.started).toHaveLength(2); // one fight at a time
  });

  it("does not guard during a request, a tool call or after stop; on the way back only point-blank", async () => {
    const h = rig();
    h.threat = { label: "fighting a zombie", urgent: false };
    h.requested = true;
    await h.tick();
    h.requested = false;
    h.tool = true;
    await h.tick();
    h.tool = false;
    h.ctl.noteStop();
    await h.tick(1_000);
    expect(h.started).toEqual([]);
    const back = rig({ visible: [{ name: "Alex", pos: { x: 40, y: 64, z: 0 } }] });
    await back.tick();
    back.threat = { label: "fighting a zombie", urgent: false };
    await back.tick();
    expect(back.started).toEqual(["heading back to the group"]);
    back.threat = { label: "fighting a zombie", urgent: true };
    await back.tick();
    expect(back.started).toHaveLength(2);
  });
});

describe("role levels", () => {
  const MIN = 60_000;
  /** Works on whatever chore it starts for a while, half a second at a time like the real thing. */
  async function work(h: ReturnType<typeof rig>, ms: number, status: Job["status"] = "done") {
    await h.tick();
    expect(h.chores.at(-1)?.kind).toBe("gather");
    for (let t = 0; t < ms; t += 500) await h.tick(500);
    await h.end!(status);
  }
  const needy = { inventory: {} };

  it("earns XP for work with a player near, not for work alone", async () => {
    const h = rig(needy);
    await work(h, 3 * MIN);
    expect(h.progress.total("survivalist")).toBeCloseTo(3, 1);
    const far = rig({ ...needy, visible: [{ name: "Alex", pos: { x: 5, y: 64, z: 0 } }] });
    await far.tick();
    far.obs = { ...far.obs!, visible: [] };
    for (let t = 0; t < 20_000; t += 500) await far.tick(500);
    await far.end?.("done");
    expect(far.progress.total("survivalist")).toBeLessThan(0.1);
  });
  it("counts a chore that was called off, not one that failed", async () => {
    const h = rig(needy);
    await work(h, MIN, "cancelled");
    expect(h.progress.total("survivalist")).toBeCloseTo(1, 1);
    const f = rig(needy);
    await work(f, MIN, "failed");
    expect(f.progress.total("survivalist")).toBe(0);
  });
  it("announces a level once and tells the server", async () => {
    const h = rig(needy);
    h.progress.add("survivalist", 29.5);
    const done = { status: "done", requestedBy: "Alex", kind: "achieve", startedAt: h.now - 5 * MIN, endedAt: h.now } as Job;
    h.ctl.creditRequest(done);
    expect(h.synced).toBe(1);
    // the model is still busy telling about the job: the news waits until it is done and has had a moment
    h.busy = true;
    await h.tick();
    h.busy = false;
    await h.tick(1000);
    expect(h.notes).toEqual([]);
    await h.tick(RESUME_GRACE_MS);
    expect(h.notes).toEqual(["[role] level up: you're a level 2 survivalist now (10% chance of double drops from mobs), from working with the players"]);
    h.ctl.creditRequest(done);
    await h.tick(RESUME_GRACE_MS);
    expect(h.notes).toHaveLength(1);
    expect(h.ctl.levelText()).toBe("level 2 (10% chance of double drops from mobs)");
    expect(h.events.filter((e) => e.kind === "role_xp")).toHaveLength(2);
  });
  it("credits nobody while no role is on, and tells the server when that changes", async () => {
    const h = rig(needy, null);
    h.ctl.creditRequest({ status: "done", requestedBy: "Alex", kind: "achieve", startedAt: 0, endedAt: 5 * MIN } as Job);
    expect(h.events.filter((e) => e.kind === "role_xp")).toEqual([]);
    expect([h.ctl.level(), h.ctl.levelText()]).toEqual([0, null]);
    await h.ctl.setRole("survivalist");
    await h.ctl.setRole("survivalist");
    expect(h.synced).toBe(1);
    await h.ctl.setRole(null);
    expect(h.synced).toBe(2);
  });
});
