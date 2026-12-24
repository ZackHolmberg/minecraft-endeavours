import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "mineflayer";

vi.mock("../memory/conversation-log.js", () => ({ recordConversation: vi.fn(async () => {}) }));
vi.mock("../skills/chat.js", () => ({
  say: vi.fn(async (bot: Bot, p: { message: string }) => { bot.chat(p.message); return { ok: true, message: "said" }; }),
  whisper: vi.fn(async (bot: Bot, p: { player: string; message: string }) => { bot.whisper(p.player, p.message); return { ok: true, message: "whispered" }; }),
}));

import { beginTask, endTask, hasReplied, markReply } from "../observability/telemetry.js";
import { createBotState, registerBotState, unregisterBotState } from "../state/index.js";
import { ACK_DELAY_MS, beginQuickAckTask, endQuickAckTask, isPureAck, isRedundantAck, withQuickAck } from "./quick-ack.js";

const NAME = "ackbot";
const slow = (ms: number) => () => new Promise<{ ok: boolean; message: string }>((r) => setTimeout(() => r({ ok: true, message: "arrived" }), ms));
let bot: Bot;
let taskId: string;

beforeEach(() => {
  vi.useFakeTimers();
  bot = { username: NAME, chat: vi.fn(), whisper: vi.fn() } as unknown as Bot;
  registerBotState(NAME, createBotState());
  taskId = beginTask(NAME);
  beginQuickAckTask(NAME, { player: "Alex", route: "name-mention" });
});
afterEach(() => {
  endTask(NAME, taskId);
  endQuickAckTask(NAME);
  unregisterBotState(NAME);
  vi.useRealTimers();
});

async function run(tool: string, ms: number) {
  const p = withQuickAck(bot, tool, slow(ms));
  await vi.advanceTimersByTimeAsync(ms);
  return p;
}

describe("withQuickAck", () => {
  it("acks a slow walk once, and tells the model", async () => {
    const r = await run("goTo", 5_000);
    expect(bot.chat).toHaveBeenCalledTimes(1);
    expect(r.message).toContain("already told them");
    const again = await run("goTo", 5_000);
    expect(bot.chat).toHaveBeenCalledTimes(1);
    expect(again.message).toBe("arrived");
  });

  it("stays quiet for quick calls, other tools, and once the model has spoken", async () => {
    await run("goTo", ACK_DELAY_MS - 100);
    await vi.advanceTimersByTimeAsync(ACK_DELAY_MS * 2);
    await run("mineBlocks", 5_000);
    markReply(NAME);
    await run("goTo", 5_000);
    expect(bot.chat).not.toHaveBeenCalled();
  });

  it("stays quiet when no player asked, after a stop, and when the task ended meanwhile", async () => {
    beginQuickAckTask(NAME, null);
    await run("goTo", 5_000);
    beginQuickAckTask(NAME, { player: "Alex", route: "name-mention" });
    const state = createBotState();
    state.cancellation.request();
    registerBotState(NAME, state);
    await run("goTo", 5_000);
    registerBotState(NAME, createBotState());
    const p = withQuickAck(bot, "goTo", slow(5_000));
    endQuickAckTask(NAME);
    await vi.advanceTimersByTimeAsync(5_000);
    await p;
    expect(bot.chat).not.toHaveBeenCalled();
  });

  it("whispers back to a whisper", async () => {
    beginQuickAckTask(NAME, { player: "Alex", route: "whisper" });
    await run("planRoute", 5_000);
    expect(bot.whisper).toHaveBeenCalledWith("Alex", expect.any(String));
    expect(bot.chat).not.toHaveBeenCalled();
  });

  it("counts as the first thing heard, but not as the model's reply (silent-turn nudge still fires)", async () => {
    await run("planRoute", 5_000);
    expect(hasReplied(NAME)).toBe(false);
    markReply(NAME);
    expect(hasReplied(NAME)).toBe(true);
    const c = endTask(NAME, taskId);
    expect(c?.quickAck).toBe(true);
    expect(c?.firstReplyMs).toBeLessThan(1_000);
  });

  it("only swallows a bare ack, and only after ours", async () => {
    expect(isRedundantAck(NAME, "omw")).toBe(false);
    await run("goTo", 5_000);
    expect(isRedundantAck(NAME, "omw!")).toBe(true);
    expect(isRedundantAck(NAME, "here! what's up")).toBe(false);
  });
});

describe("isPureAck", () => {
  it.each(["omw", "On my way!", "sure, coming", "ok on it", "yep, one sec", "let me check"])("%s", (t) => expect(isPureAck(t)).toBe(true));
  it.each(["sure", "omw, watch the creeper", "coming up is a cave", "let me check your chest first", "sure, north 20 then east", "I'm here", ""])("not: %s", (t) => expect(isPureAck(t)).toBe(false));
});
