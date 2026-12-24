import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maxHealth } from "../mineflayer-glue/max-health.js";
import { PerkSync, readReply } from "./perk-sync.js";

const OK = "Triggered [role_perk] (set value to 103)";
const NOT_YET = "You cannot trigger this objective yet";
const MISSING = "Unknown scoreboard objective 'role_perk'";

function rig(answers: Array<string | null>) {
  const bot = Object.assign(new EventEmitter(), { entity: {}, said: [] as string[], chat(line: string) {
    bot.said.push(line);
    const a = answers.shift();
    if (a) setTimeout(() => bot.emit("messagestr", a, "system"), 10);
  } });
  const s = { value: 103 };
  return { bot, s, sync: new PerkSync(bot as unknown as Bot, "Steve", () => s.value) };
}

describe("PerkSync", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("reads the server's answers", () => {
    expect([OK, NOT_YET, MISSING, "Alex joined the game"].map(readReply)).toEqual(["set", "not_yet", "missing", null]);
  });
  it("tells the server after joining and again after a respawn", async () => {
    const { bot, sync } = rig([OK, OK]);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(bot.said).toEqual(["/trigger role_perk set 103"]);
    expect(sync.installed).toBe(true);
    bot.emit("spawn");
    await vi.advanceTimersByTimeAsync(2_100);
    expect(bot.said).toHaveLength(2);
  });
  it("tries again when the server hasn't enabled it yet", async () => {
    const { bot, sync } = rig([NOT_YET, OK]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bot.said).toHaveLength(2);
    expect(sync.installed).toBe(true);
  });
  it("gives up quietly without the datapack", async () => {
    const { bot, sync } = rig([MISSING]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bot.said).toHaveLength(1);
    expect(sync.installed).toBe(false);
  });
  it("folds changes made meanwhile into one more try with the newest value", async () => {
    const { bot, s, sync } = rig([OK, OK]);
    await vi.advanceTimersByTimeAsync(2_001);
    s.value = 201; void sync.push();
    s.value = 202; void sync.push();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(bot.said).toEqual(["/trigger role_perk set 103", "/trigger role_perk set 202"]);
  });
  it("isn't fooled by a player typing the same words", async () => {
    const { bot, sync } = rig([null]);
    await vi.advanceTimersByTimeAsync(2_001);
    bot.emit("messagestr", `<Alex> ${MISSING}`, "chat");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sync.installed).toBeNull();
  });
  it("stops when the connection ends", async () => {
    const { bot } = rig([]);
    bot.emit("end");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bot.said).toEqual([]);
  });
});

describe("maxHealth", () => {
  const of = (attributes?: object): number => maxHealth({ entity: { attributes } } as unknown as Bot);
  it("is 20 unless the server says otherwise", () => {
    expect([of(), of({}), of({ "minecraft:max_health": { value: 20, modifiers: [] } })]).toEqual([20, 20, 20]);
    expect(of({ "minecraft:max_health": { value: 20, modifiers: [{ amount: 4, operation: 0 }] } })).toBe(24);
  });
});
