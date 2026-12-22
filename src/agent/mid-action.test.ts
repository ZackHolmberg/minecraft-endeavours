import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "mineflayer";

/** Scripted stand-in for the SDK: each query() is one session; the test decides what its "model" does. */
type Handler = (args: unknown) => Promise<unknown>;
interface Session { side: boolean; sent: string[]; call: (tool: string, args: unknown) => Promise<unknown>; tools: string[]; closed: boolean; finish: (subtype?: string) => void; crash: () => void }
const sessions = vi.hoisted(() => [] as unknown[]) as Session[];

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (name: string, _d: string, _s: unknown, handler: Handler) => ({ name, handler }),
  createSdkMcpServer: (o: { tools: unknown[] }) => ({ tools: o.tools }),
  startup: async () => { throw new Error("no warm sessions here"); },
  query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: string } }>; options: { systemPrompt: string; mcpServers: Record<string, { tools: Array<{ name: string; handler: Handler }> }> } }) => {
    const out: unknown[] = [];
    let wake: (() => void) | null = null;
    let end = false;
    let err: Error | null = null;
    const tools = Object.values(options.mcpServers)[0]!.tools;
    const kick = () => { wake?.(); wake = null; };
    const s: Session = {
      side: options.systemPrompt.includes("hands are busy"),
      sent: [],
      tools: tools.map((t) => t.name),
      closed: false,
      call: (name, args) => tools.find((t) => t.name === name)!.handler(args),
      finish: (subtype = "success") => { out.push({ type: "result", subtype, usage: {} }); kick(); },
      crash: () => { err = new Error("boom"); kick(); },
    };
    sessions.push(s);
    void (async () => { for await (const m of prompt) s.sent.push(m.message.content); })();
    return {
      close: () => { s.closed = true; end = true; kick(); },
      interrupt: async () => {},
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (out.length > 0) { yield out.shift(); continue; }
          if (err) throw err;
          if (end) return;
          await new Promise<void>((r) => { wake = r; });
        }
      },
    };
  },
}));
vi.mock("../memory/conversation-log.js", () => ({ recordConversation: vi.fn(async () => {}) }));
vi.mock("./planning-context.js", () => ({ buildAgentContext: vi.fn(async () => "CONTEXT") }));

// npc-agent first: the registry and the tools import each other, and this is the app's load order
import "./npc-agent.js";
import { ClaudeBackend } from "./backend/claude-backend.js";
import { midActionNote, resolveMidAction } from "./mid-action.js";
import { SKILL_SPECS } from "../skills/registry.js";
import { createBotState, registerBotState, unregisterBotState, type BotState } from "../state/index.js";
import type { BotConfig } from "../types.js";

let NAME = "";
let seq = 0; // a fresh bot per test: chat pacing is remembered per name
const chat = (text: string) => `[public chat] <Alex> ${text}\n(they said your name; reply with say.)`;
const goTo = SKILL_SPECS.find((s) => s.name === "goTo")!;
const realRun = goTo.run;
let bot: Bot;
let state: BotState;
let backend: ClaudeBackend;
let arrive: () => void;
let walking: number;
const mains = () => sessions.filter((s) => !s.side);
const sides = () => sessions.filter((s) => s.side);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  NAME = `midbot${++seq}`;
  sessions.length = 0;
  walking = 0;
  bot = { username: NAME, chat: vi.fn(), whisper: vi.fn(), players: { Alex: {} } } as unknown as Bot;
  state = createBotState();
  registerBotState(NAME, state);
  // a walk that ends when told to, or soon after a stop, like the real one
  goTo.run = async () => {
    const token = state.currentTool.begin("goTo");
    walking += 1;
    state.cancellation.begin();
    let there = false;
    arrive = () => { there = true; };
    while (!there && !state.cancellation.isRequested()) await new Promise((r) => setTimeout(r, 100));
    walking -= 1;
    state.currentTool.end(token);
    return { ok: true, message: there ? "arrived" : "cancelled" };
  };
  backend = new ClaudeBackend({ bot, botConfig: { username: NAME, model_hint: "haiku", backend: "claude", session_mode: "per_task" } as BotConfig });
  backend.pushUserMessage(chat("steve go to the village"));
  await tick();
  void mains()[0]!.call("goTo", {});
  await tick(1_500);
});
afterEach(async () => {
  await backend.stop();
  state.cancellation.request();
  await tick(1_000);
  goTo.run = realRun;
  unregisterBotState(NAME);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The walk ends and the task reports back, as the real one does (a mute task would get a "you said nothing" nudge). */
async function endFirstTask() {
  arrive();
  await tick(200);
  const said = mains()[0]!.call("say", { message: "made it to the village" });
  await tick(800);
  await said;
  mains()[0]!.finish();
}

async function interject(text: string) {
  backend.pushUserMessage(chat(text));
  await tick(300);
  return sides()[sides().length - 1]!;
}

describe("a message during a long action", () => {
  it("opens one session that can talk and decide but not act", async () => {
    const side = await interject("steve how far is it?");
    expect(sides()).toHaveLength(1);
    expect([...side.tools].sort()).toEqual(["doAfter", "inspect", "say", "switchNow", "whisper"]);
    expect(side.sent[0]).toContain("steve how far is it?");
    expect(side.sent[0]).toContain("request: [public chat] <Alex> steve go to the village");
    expect(side.sent[0]).toContain("doing: goTo");
  });

  it("answers and carries on: the walk isn't touched and the message isn't handled twice", async () => {
    const side = await interject("steve how far is it?");
    await side.call("say", { message: "about halfway there" });
    side.finish();
    await tick(500);
    expect(bot.chat).toHaveBeenCalledWith("about halfway there");
    expect(walking).toBe(1);
    expect(mains()[0]!.closed).toBe(false);
    await endFirstTask();
    await tick(2_000);
    expect(mains()).toHaveLength(1);
    expect(sides()).toHaveLength(1);
  });

  it("doAfter: keeps walking, then does it in a task that knows what was promised", async () => {
    const side = await interject("steve then grab some coal");
    const done = side.call("doAfter", { reply: "sure, right after this" });
    await tick(800);
    await done;
    expect(walking).toBe(1);
    expect(state.cancellation.isRequested()).toBe(false);
    expect(mains()).toHaveLength(1);
    await endFirstTask();
    await tick(500);
    expect(mains()).toHaveLength(2);
    expect(mains()[1]!.sent[0]).toContain("grab some coal");
    expect(mains()[1]!.sent[0]).toContain('You already answered them: "sure, right after this"');
    expect(sides()).toHaveLength(1);
  });

  it("switchNow: stops the walk first, and only then starts the new task", async () => {
    const side = await interject("steve forget that, come here");
    const done = side.call("switchNow", { reply: "ok, coming" });
    expect(state.cancellation.isRequested()).toBe(true);
    expect(mains()[0]!.closed).toBe(true);
    expect(mains()).toHaveLength(1);
    await tick(1_500);
    await done;
    expect(walking).toBe(0);
    expect(mains()).toHaveLength(2);
    expect(mains()[1]!.sent[0]).toContain("forget that, come here");
    expect(mains()[1]!.sent[0]).toContain("NOT finished");
  });

  it("a dropped task's dying process can neither act nor speak nor end the new task", async () => {
    const side = await interject("steve forget that, come here");
    const done = side.call("switchNow", { reply: "ok, coming" });
    await tick(1_500);
    await done;
    expect(mains()).toHaveLength(2);
    const said = vi.mocked(bot.chat).mock.calls.length;
    await mains()[0]!.call("goTo", {});
    await mains()[0]!.call("say", { message: "still off to the village" });
    mains()[0]!.finish();
    await tick(500);
    expect(walking).toBe(0);
    expect(bot.chat).toHaveBeenCalledTimes(said);
    expect(mains()[1]!.closed).toBe(false);
    expect(backend.isBusy()).toBe(true);
  });

  it.each([
    ["crashes", (s: Session) => s.crash()],
    ["hangs", () => {}],
    ["says and decides nothing", (s: Session) => s.finish()],
  ])("never loses the message when the session %s", async (_n, act) => {
    act(await interject("steve grab some coal"));
    await tick(16_000);
    expect(walking).toBe(1);
    await endFirstTask();
    await tick(500);
    expect(mains()).toHaveLength(2);
    expect(mains()[1]!.sent[0]).toContain("grab some coal");
  });

  it("a bare 'sure' without a decision still gets done afterwards", async () => {
    const side = await interject("steve grab some coal");
    await side.call("say", { message: "sure, on it" });
    side.finish();
    await tick(500);
    await endFirstTask();
    await tick(500);
    expect(mains()).toHaveLength(2);
  });

  it("waits for the decision when the action ends first, so nothing is answered twice", async () => {
    const side = await interject("steve how far is it?");
    await endFirstTask();
    await tick(500);
    expect(mains()).toHaveLength(1);
    expect(backend.isBusy()).toBe(true);
    await side.call("say", { message: "just got here" });
    side.finish();
    await tick(500);
    expect(mains()).toHaveLength(1);
    expect(backend.isBusy()).toBe(false);
  });

  it("switchNow after the action already ended is just the next task", async () => {
    const side = await interject("steve come here");
    await endFirstTask();
    await tick(200);
    const done = side.call("switchNow", { reply: "coming" });
    await tick(1_000);
    await done;
    expect(mains()).toHaveLength(2);
    expect(mains()[1]!.sent[0]).not.toContain("NOT finished");
  });

  it("a player stop beats a decision in progress", async () => {
    const side = await interject("steve grab some coal");
    await backend.interruptCurrentEvent();
    backend.pushUserMessage(chat("steve stop"));
    expect(side.closed).toBe(true);
    await tick(1_000);
    expect(walking).toBe(0);
    expect(mains()).toHaveLength(2);
    expect(mains()[1]!.sent[0]).toContain("grab some coal");
    expect(mains()[1]!.sent[0]).toContain("steve stop");
    expect(sides()).toHaveLength(1);
  });

  it("looks at a second message too, and says what is already waiting", async () => {
    const first = await interject("steve then grab some coal");
    const done = first.call("doAfter", { reply: "sure thing, after this" });
    await tick(800);
    await done;
    await tick(100);
    const second = await interject("steve and some sand");
    expect(sides()).toHaveLength(2);
    expect(second.sent[0]).toContain("already waiting for afterwards: [public chat] <Alex> steve then grab some coal");
  });

  it("leaves job reports and role notices to the normal queue", async () => {
    backend.pushUserMessage("[job finished] 10 oak logs");
    await tick(2_000);
    expect(sides()).toHaveLength(0);
  });
});

it("a quick action is not worth a second session", async () => {
  arrive();
  await tick(200);
  void mains()[0]!.call("goTo", {});
  backend.pushUserMessage(chat("steve how far?"));
  await tick(500);
  await endFirstTask();
  await tick(500);
  expect(sides()).toHaveLength(0);
  expect(mains()).toHaveLength(2);
});

describe("resolveMidAction", () => {
  const base = { decision: null, said: [] as string[], completed: true, soft: false };
  it("maps what happened to what becomes of the message", () => {
    expect(resolveMidAction({ ...base, decision: "now", said: ["ok"] })).toBe("now");
    expect(resolveMidAction({ ...base, said: ["about halfway"] })).toBe("answered");
    expect(resolveMidAction({ ...base, said: ["on it"] })).toBe("later");
    expect(resolveMidAction(base)).toBe("unresolved");
    expect(resolveMidAction({ ...base, soft: true })).toBe("ignored");
    expect(resolveMidAction({ ...base, soft: true, completed: false })).toBe("unresolved");
  });
  it("only mentions an answer when there was one", () => {
    expect(midActionNote("later", "x", [])).not.toContain("already answered");
  });
});
