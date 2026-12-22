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
import { asksForInfo, midActionNote, resolveMidAction, soundsUrgent } from "./mid-action.js";
import { jobGuardRefusal } from "./skill-tools.js";
import { recordConversation } from "../memory/conversation-log.js";
import { noteRoutedChat } from "../observability/telemetry.js";
import { registerJobRunner, unregisterJobRunner } from "../jobs/registry.js";
import type { JobRunner } from "../jobs/runner.js";
import type { Job } from "../jobs/types.js";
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
  bot = { username: NAME, chat: vi.fn(), whisper: vi.fn(), players: { Alex: { entity: { position: { x: 10.5, y: 64, z: -3.2 } } } } } as unknown as Bot;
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
    // the live run: a status answer that contains "on my way" was taken for a promise and given twice
    expect(resolveMidAction({ ...base, said: ["walking over to 860 64 -12 right now, still on my way"], question: true })).toBe("answered");
    expect(resolveMidAction(base)).toBe("unresolved");
    expect(resolveMidAction({ ...base, soft: true })).toBe("ignored");
    expect(resolveMidAction({ ...base, soft: true, completed: false })).toBe("unresolved");
  });
  it("only mentions an answer when there was one", () => {
    expect(midActionNote({ decision: "later", running: "x", said: [] })).not.toContain("already answered");
  });
});

describe("reading the message", () => {
  const names = ["Steve_AI", "steve"];
  it.each(["steve what are you up to right now?", "steve, how much longer?", "steve are you coming back", "where are you", "Steve_AI do you have torches?"])("%s only wants an answer", (t) => {
    expect(asksForInfo(chat(t), names)).toBe(true);
  });
  it.each(["steve can you grab some coal?", "steve then give me 3 bread", "steve come here", "steve could you also bring torches", "steve how about you get some wood", "steve why don't you follow me"])("%s asks for something", (t) => {
    expect(asksForInfo(chat(t), names)).toBe(false);
  });
  it("knows trouble from a wish", () => {
    expect(soundsUrgent(chat("steve help, creeper!"))).toBe(true);
    expect(soundsUrgent(chat("steve come over here please"))).toBe(false);
  });
});

describe("another player asks while the action is for someone else", () => {
  const from = (player: string, text: string) => {
    noteRoutedChat(NAME, { player, route: "name-mention", at: Date.now() } as Parameters<typeof noteRoutedChat>[1]);
    backend.pushUserMessage(`[public chat] <${player}> ${text}\n(they said your name; reply with say.)`);
  };
  beforeEach(async () => {
    // a walk Tess asked for, instead of the anonymous one of the outer setup
    await endFirstTask();
    await tick(500);
    from("Tess", "steve go to the hill");
    await tick(100);
    void mains()[1]!.call("goTo", {});
    await tick(1_500);
  });

  it("does not drop it for a wish, and says why", async () => {
    from("Anna", "steve come over here please");
    await tick(300);
    const side = sides()[0]!;
    expect(side.sent[0]).toContain("that is for Tess");
    const r = JSON.stringify(await side.call("switchNow", { reply: "leaving Tess for you" }));
    expect(r).toContain("Tess asked for what you're doing");
    expect(walking).toBe(1);
    expect(bot.chat).not.toHaveBeenCalledWith("leaving Tess for you");
    const done = side.call("doAfter", { reply: "sure, once Tess is sorted" });
    await tick(800);
    await done;
    expect(walking).toBe(1);
  });

  it("drops it when they are in danger, and remembers who is still waiting", async () => {
    from("Anna", "steve help, creeper!");
    await tick(300);
    const done = sides()[0]!.call("switchNow", { reply: "coming!" });
    await tick(1_500);
    await done;
    expect(walking).toBe(0);
    expect(mains()[2]!.sent[0]).toContain("Tess is still waiting for that");
  });

  it("lets the same player change their mind", async () => {
    from("Tess", "steve come back");
    await tick(300);
    const done = sides()[0]!.call("switchNow", { reply: "ok" });
    await tick(1_500);
    await done;
    expect(walking).toBe(0);
  });
});

describe("a request while a background job runs", () => {
  let job: Job | null;
  const runner = { isRunning: () => job?.status === "running", current: () => job, currentRequested: () => job, isChoreRunning: () => false, hasRequestedJob: () => job?.status === "running", cancel: async () => {}, dispose: async () => {} };
  const logs = () => ({ kind: "achieve", status: "running", goals: [{ item: "oak_log", count: 12 }], deliverTo: "Alex", requestedBy: "Alex" }) as unknown as Job;
  beforeEach(async () => {
    await endFirstTask();
    await tick(500);
    job = logs();
    await registerJobRunner(NAME, runner as unknown as JobRunner);
  });
  afterEach(async () => {
    job = null;
    await unregisterJobRunner(NAME);
  });
  async function postpone() {
    backend.pushUserMessage(chat("steve then give me 3 bread"));
    await tick(300);
    const m = mains()[1]!;
    const done = m.call("doAfter", { request: "give Alex 3 bread", reply: "sure, after the logs" });
    await tick(1_000);
    await done;
    m.finish();
    await tick(200);
  }

  it("is held until the job is over, then handled together with the report", async () => {
    await postpone();
    expect(bot.chat).toHaveBeenCalledWith("sure, after the logs");
    await tick(20_000);
    expect(mains()).toHaveLength(2);
    expect(backend.isBusy()).toBe(false);
    job!.status = "done";
    backend.pushUserMessage("[job finished] achieve oak_log x12");
    await tick(500);
    expect(mains()).toHaveLength(3);
    const text = mains()[2]!.sent[0]!;
    expect(text).toContain("[job finished]");
    expect(text).toContain('Still to do: "give Alex 3 bread"');
    expect(text).toContain("has NOT been done yet");
  });

  it("comes back with the place where they stood", async () => {
    noteRoutedChat(NAME, { player: "Alex", route: "name-mention", at: Date.now() } as Parameters<typeof noteRoutedChat>[1]);
    await postpone();
    job!.status = "cancelled";
    await tick(1_000);
    expect(mains()[2]!.sent[0]).toContain("Alex was at 10 64 -4");
  });

  it("is not remembered as done", async () => {
    vi.mocked(recordConversation).mockClear();
    await postpone();
    const outcome = vi.mocked(recordConversation).mock.calls.map((c) => c[1]).find((e) => e.kind === "outcome");
    expect(outcome!.text).toContain("NOT done yet");
  });

  it("also comes back when the job ends without a report", async () => {
    await postpone();
    job!.status = "cancelled";
    await tick(1_000);
    expect(mains()).toHaveLength(3);
    expect(mains()[2]!.sent[0]).toContain("give Alex 3 bread");
  });

  it("tells a task in between what is already on hold", async () => {
    await postpone();
    backend.pushUserMessage(chat("steve how's it going?"));
    await tick(300);
    expect(mains()).toHaveLength(3);
    expect(mains()[2]!.sent[0]).toContain('Already on hold for when the running job is over');
    expect(mains()[2]!.sent[0]).not.toContain("has NOT been done yet");
  });

  it("is off after a stop, but the stop task knows about it", async () => {
    await postpone();
    job!.status = "cancelled";
    backend.releaseHeld();
    backend.pushUserMessage(chat("steve stop"));
    await tick(500);
    expect(mains()).toHaveLength(3);
    expect(mains()[2]!.sent[0]).toContain("Don't do it unless they ask again");
  });

  it("holds what a mid-action session put off while a launcher was still starting the job", async () => {
    job = null;
    backend.pushUserMessage(chat("steve go to the hill"));
    await tick(100);
    void mains()[1]!.call("goTo", {}); // stands in for a slow launcher
    await tick(1_500);
    const side = await interject("steve and torches for Anna");
    const done = side.call("doAfter", { reply: "sure, right after" });
    await tick(800);
    await done;
    job = logs();
    arrive();
    const said = mains()[1]!.call("say", { message: "logs coming up" });
    await tick(800);
    await said;
    mains()[1]!.finish();
    await tick(5_000);
    expect(mains().filter((m) => m.sent[0]?.includes("torches for Anna") && m.sent[0].includes("NOT been done yet"))).toHaveLength(0);
    job.status = "done";
    await tick(1_000);
    expect(mains().filter((m) => m.sent[0]?.includes("torches for Anna") && m.sent[0].includes("NOT been done yet"))).toHaveLength(1);
  });

  it("without a job there is nothing to wait for", async () => {
    job = null;
    backend.pushUserMessage(chat("steve give me 3 bread"));
    await tick(300);
    expect(JSON.stringify(await mains()[1]!.call("doAfter", { request: "x", reply: "later" }))).toContain("do it now");
  });

  it("another job does not silently replace it", () => {
    expect(jobGuardRefusal("achieve", job, ["Alex"])).toContain("doAfter");
    expect(jobGuardRefusal("goTo", job, ["Alex"])).toBeNull(); // "come here" from the owner: their call, as before
    expect(jobGuardRefusal("goTo", job, ["Anna"])).toContain("for Alex");
    expect(jobGuardRefusal("stop", job, ["Anna"])).toBeNull();
    expect(jobGuardRefusal("say", job, ["Anna"])).toBeNull();
    expect(jobGuardRefusal("achieve", { ...job!, status: "cancelled" }, ["Anna"])).toBeNull();
    expect(jobGuardRefusal("achieve", { ...job!, kind: "follow" }, ["Alex"])).toBeNull();
  });
});

it("a task that only talked is not remembered as finished", async () => {
  vi.mocked(recordConversation).mockClear();
  arrive();
  await endFirstTask();
  backend.pushUserMessage(chat("steve thanks"));
  await tick(300);
  const m = mains()[1]!;
  const said = m.call("say", { message: "any time" });
  await tick(900);
  await said;
  m.finish();
  await tick(300);
  const outcomes = vi.mocked(recordConversation).mock.calls.map((c) => c[1]).filter((e) => e.kind === "outcome");
  expect(outcomes[outcomes.length - 1]!.text).toContain("only talked");
});
