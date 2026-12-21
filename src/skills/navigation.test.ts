import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";

vi.mock("./pathfinder-config.js", () => ({
  ensureMovements: () => {},
  diggingDepth: () => 0,
  withDiggingMovements: (_b: unknown, _o: unknown, fn: () => unknown) => fn(),
}));
vi.mock("./auto-behaviors.js", () => ({ isSurfacing: () => false, surfaceInterrupted: async () => false, surfaceNow: async () => false }));
vi.mock("../observability/telemetry.js", () => ({ recordEvent: () => {} }));

const { navigate } = await import("./navigation.js");

/** A bot that never moves: pathfinder.goto hangs until the goal is dropped (what navigate's watchdog does). */
function fakeBot(inWater = false) {
  const bot = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let reject: ((e: Error) => void) | null = null;
  Object.assign(bot, {
    username: `NavTest${Math.random()}`,
    entity: { position: new Vec3(0.5, 60, 0.5), isInWater: inWater },
    pathfinder: {
      thinkTimeout: 5000,
      isMining: () => false,
      isBuilding: () => false,
      goto: () => new Promise<void>((_res, rej) => { reject = rej; }),
      setGoal: (g: unknown) => { if (g === null && reject) reject(new Error("GoalChanged: The goal was changed before it could be completed!")); },
    },
  });
  return bot;
}

const goal = { isEnd: () => false } as never;
const run = (bot: ReturnType<typeof fakeBot>) => navigate(bot as never, goal, { label: "the cave mouth", target: new Vec3(40, 60, 0), timeoutMs: 120_000 });

describe("navigate's stuck check", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("does not count time spent planning the route as being stuck", async () => {
    const bot = fakeBot();
    let done = false;
    const p = run(bot).then((r) => { done = true; return r; });
    bot.emit("path_update", { status: "partial", path: [] });
    await vi.advanceTimersByTimeAsync(15_000); // planning: excused
    expect(done).toBe(false);
    bot.emit("path_update", { status: "success", path: [] });
    await vi.advanceTimersByTimeAsync(13_000); // planned, then no movement for 12 s+
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.message).toContain("stuck (moved < 1.5 blocks in 12s)");
  });

  it("planning again after a reset is excused too", async () => {
    const bot = fakeBot();
    let done = false;
    const p = run(bot).then((r) => { done = true; return r; });
    bot.emit("path_update", { status: "success", path: [] });
    await vi.advanceTimersByTimeAsync(8_000);
    bot.emit("path_reset", "stuck");
    await vi.advanceTimersByTimeAsync(10_000); // 18 s without moving, but re-planning since 8 s
    expect(done).toBe(false);
    bot.emit("path_update", { status: "noPath", path: [] });
    await vi.advanceTimersByTimeAsync(13_000);
    expect((await p).ok).toBe(false);
  });

  it("gives a swimming bot 20 s instead of 12", async () => {
    const bot = fakeBot(true);
    let done = false;
    const p = run(bot).then((r) => { done = true; return r; });
    bot.emit("path_update", { status: "success", path: [] });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    const r = await p;
    expect(r.message).toContain("stuck (moved < 1.5 blocks in 20s)");
  });
});
