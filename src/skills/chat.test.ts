import { describe, expect, it } from "vitest";
import type { Bot } from "mineflayer";
import { isNearDuplicate, say, setChatGuardToolNames, setNearDuplicateGuard, splitChatLine, toolNameIn, whisper } from "./chat.js";

describe("isNearDuplicate (completion-message dedupe)", () => {
  it("catches the live double: 'Done, the CH logo is up…' then 'The CH logo is finished…'", () => {
    const a = "Done, the CH logo is up. Blue background, red C, white H, 15 wide and 9 deep. The ground here is uneven sand so I laid it one block up, at the level just above the sand. Want me to change anything?";
    const b = "The CH logo is finished: blue background, red C, white H, about 15 wide. Want any changes?";
    expect(isNearDuplicate(a, b)).toBe(true);
    expect(isNearDuplicate(b, a)).toBe(true);
  });

  it("leaves short replies and differing numbers alone", () => {
    expect(isNearDuplicate("on it", "on it, grabbing the wood")).toBe(false);
    expect(isNearDuplicate("done, 16 oak logs. want planks too?", "done, 16 birch logs. want planks too?")).toBe(false);
    const a = "I put 16 oak logs in the chest next to the house, want me to grab more wood now";
    const b = "I put 8 oak logs in the chest next to the house, want me to grab more wood now";
    expect(isNearDuplicate(a, b)).toBe(false);
  });

  it("does not flag unrelated long lines", () => {
    expect(
      isNearDuplicate(
        "sure, I can build a five by five oak hut next to that tree, sound good to you?",
        "heading to the mine now, I'll grab some coal and iron and be back in a few minutes",
      ),
    ).toBe(false);
  });
});

describe("say near-duplicate guard scope (completion lines are never dropped)", () => {
  const ACK = "building the five by five oak house with a door and two windows now";
  const DONE = "the five by five oak house is up with a door and two windows";
  const mk = (name: string): { bot: Bot; sent: string[] } => {
    const sent: string[] = [];
    return { bot: { username: name, chat: (m: string) => sent.push(m) } as unknown as Bot, sent };
  };

  it("a job report line is sent even right after a similar ack", async () => {
    const { bot, sent } = mk("DupA");
    setNearDuplicateGuard("DupA", "off");
    await say(bot, { message: ACK });
    setNearDuplicateGuard("DupA", "report");
    const r = await say(bot, { message: DONE });
    expect((r.state as { duplicate?: boolean } | undefined)?.duplicate).toBeFalsy();
    expect(sent).toEqual([ACK, DONE]);
  });

  it("a nudged turn is not compared against the player-task ack", async () => {
    const { bot, sent } = mk("DupB");
    setNearDuplicateGuard("DupB", "off");
    await say(bot, { message: ACK });
    setNearDuplicateGuard("DupB", "nudge");
    await say(bot, { message: DONE });
    expect(sent).toHaveLength(2);
  });

  it("a nudged turn that restates the job report is still dropped", async () => {
    const { bot, sent } = mk("DupC");
    setNearDuplicateGuard("DupC", "report");
    await say(bot, { message: DONE });
    setNearDuplicateGuard("DupC", "nudge");
    const r = await say(bot, { message: "the five by five oak house is finished with a door and two windows" });
    expect((r.state as { duplicate?: boolean } | undefined)?.duplicate).toBe(true);
    expect(sent).toEqual([DONE]);
  });
});

describe("splitChatLine (long replies go out as whole-word lines)", () => {
  // The live 263-char reply the server cut at "...or if you can buil".
  const LIVE = "it's a pit, every side rises 10+ blocks. easiest way is north-east but the walls are too steep to walk, and I'm empty-handed with no pickaxe or blocks to build up with. toss me some cobblestone and a pickaxe and I can dig us a stair out. or if you can build us a way up, I'll follow.";

  it("leaves a short line alone", () => {
    expect(splitChatLine("on it")).toEqual({ parts: ["on it"], truncated: false });
    expect(splitChatLine("x".repeat(256)).parts).toHaveLength(1);
  });

  it("breaks after a sentence, never mid-word", () => {
    const { parts, truncated } = splitChatLine(LIVE);
    expect(truncated).toBe(false);
    expect(parts).toEqual([
      "it's a pit, every side rises 10+ blocks. easiest way is north-east but the walls are too steep to walk, and I'm empty-handed with no pickaxe or blocks to build up with. toss me some cobblestone and a pickaxe and I can dig us a stair out.",
      "or if you can build us a way up, I'll follow.",
    ]);
    expect(parts.join(" ")).toBe(LIVE);
  });

  it("falls back to a comma, then a space", () => {
    const comma = splitChatLine("aaaa bbbb, cccc dddd eeee", 20);
    expect(comma.parts).toEqual(["aaaa bbbb,", "cccc dddd eeee"]);
    const space = splitChatLine("aaaa bbbb cccc dddd eeee", 20);
    expect(space.parts).toEqual(["aaaa bbbb cccc dddd", "eeee"]);
    for (const p of [...comma.parts, ...space.parts]) expect(p.length).toBeLessThanOrEqual(20);
  });

  it("cuts a word longer than a line, and marks a message past the line cap", () => {
    expect(splitChatLine("y".repeat(25), 10).parts).toEqual(["y".repeat(10), "y".repeat(10), "y".repeat(5)]);
    const long = splitChatLine(Array.from({ length: 40 }, (_, i) => `word${i}`).join(" "), 30, 2);
    expect(long.truncated).toBe(true);
    expect(long.parts).toHaveLength(2);
    expect(long.parts[1]!.endsWith("…")).toBe(true);
    for (const p of long.parts) expect(p.length).toBeLessThanOrEqual(30);
  });

  it("say sends every line and tells the model it split", async () => {
    const sent: string[] = [];
    const bot = { username: "SplitA", chat: (m: string) => sent.push(m) } as unknown as Bot;
    setNearDuplicateGuard("SplitA", "off");
    const r = await say(bot, { message: LIVE });
    expect(sent).toHaveLength(2);
    expect(sent.every((l) => l.length <= 256)).toBe(true);
    expect(r.message).toContain("(sent as 2 lines)");
  });
});

describe("tool names never reach chat", () => {
  setChatGuardToolNames(["goTo", "planRoute", "followPlayer", "inspect", "build", "find", "stop"]);

  it("catches the live line and other tool names", () => {
    expect(toolNameIn("Route out is about 69 blocks. Want me to lead you out with goTo?")).toBe("goTo");
    expect(toolNameIn("I can planroute it for you")).toBe("planRoute");
    expect(toolNameIn("calling inspect({what:'build'}) now")).toBe("inspect");
    expect(toolNameIn("use `find` for that")).toBe("find");
  });

  it("leaves ordinary words alone", () => {
    for (const line of ["want me to lead the way?", "I'll build it next to the tree", "let me find you", "stop right there", "let me inspect your house", "go to the village xD", "I would say (quietly) go north"]) {
      expect(toolNameIn(line)).toBeNull();
    }
  });

  it("say and whisper refuse the line and send nothing", async () => {
    const sent: string[] = [];
    const bot = { username: "GuardA", players: { sep25: {} }, chat: (m: string) => sent.push(m), whisper: (_p: string, m: string) => sent.push(m) } as unknown as Bot;
    const r = await say(bot, { message: "want me to lead you out with goTo?" });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('"goTo"');
    expect((await whisper(bot, { player: "sep25", message: "I'll followPlayer you" })).ok).toBe(false);
    expect(sent).toEqual([]);
  });
});
