/**
 * Mid-action messages: a player talks to the bot while its task session is blocked inside a long tool call (a walk,
 * mining, a fight). A small second session reads the message and decides ONE thing: answer it and carry on, do it
 * after the current action, or drop the current action for it. `ClaudeBackend.runMidAction` drives it.
 *
 * Safety comes from the shape, not from the prompt:
 *  - This session has no action tools at all. It can talk, look, and record a decision; the work itself is always done
 *    by an ordinary task session, so two sessions can never drive the body at once.
 *  - The message stays in the normal queue while this runs. Whatever goes wrong here (timeout, error, no decision, a
 *    bare "sure" that promises work), it is still there and is handled after the current task, as before.
 */

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { Bot } from "mineflayer";
import { z } from "zod";
import type { SkillSpec } from "../skills/registry.js";
import type { SkillResult } from "../skills/types.js";
import { toClaudeMcpServer } from "./backend/adapters.js";
import { looksLikeAck } from "./backend/early-end.js";
import { MCP_SERVER_NAME, allowedToolNamesFor, talkOnlySpecs, type InFlightTool } from "./skill-tools.js";

/** A tool must have been running this long first: a shorter one is over before a second session could answer. */
export const MID_ACTION_MIN_TOOL_MS = 1_000;

export type MidActionDecision = "later" | "now";
/** later / now: leave it queued (now = the running task was dropped). answered / ignored: done with it. unresolved: queue it as if nobody had looked. */
export type MidActionOutcome = MidActionDecision | "answered" | "ignored" | "unresolved";

export function midActionSystemPrompt(botUsername: string): string {
  return `You are ${botUsername}, a player on a small Minecraft server shared by a group of friends. Everyone sees you as a normal player. Right now your hands are busy with something a player asked for, and someone just said something in chat. Deal with the message; the action keeps running by itself.

Pick exactly ONE:
1. It only needs an answer (a question, small talk, "thanks", "how much longer?") → say it (or whisper, if they whispered). The action carries on.
2. It asks for something else to be done, and what you're doing is still wanted ("then grab some coal too", "also bring torches", "come here when you're done") → doAfter. You do it as soon as the current action is over.
3. It cancels, corrects or replaces what you're doing, or can't wait ("don't mine, use the blocks I gave you", "not that one, the oak", "forget that, come here", "help, creeper!") → switchNow. The current action stops at once and you deal with the message.

Rules:
- You can't act from here, only talk and pick. So never promise anything with say alone: "sure" or "on it" for new work goes in the reply of doAfter / switchNow, otherwise it never happens.
- "come here" or "follow me" on its own, from the player you're working for → switchNow. "wait, also ..." is an addition → doAfter.
- A different player than the one you're working for wants something → doAfter, even "come here". switchNow for them only if they're in danger.
- If the note says you weren't named and it clearly isn't for you, end your turn without calling any tool. When it isn't clear that they want you to stop, don't switchNow.
- Only say what is true in the context below: you can't see the action's result yet, so never say it is done or how it turned out. You don't know how long is left: no "almost there" or "a few more seconds" unless your position, inventory and the target show it; otherwise say what you're doing ("still walking over there").
- For an opinion or a fact about what's around you, inspect first, then say.

How to talk: short, casual, plain text, one line. No markdown or emojis. Plain text outside the tools is invisible to players. Never mention tools, tasks, queues or being busy "in the background". Good: "still on my way over" · "sure, right after this" · "oh ok, using those instead".`;
}

/** What the session is told after the world context: the running action, what is already waiting, then the message(s). */
export function midActionMessage(opts: {
  context: string | null;
  tool: Pick<InFlightTool, "name" | "args" | "since">;
  request: string;
  /** Who asked for the running action, when it was not (only) the player talking now. */
  owner?: string | null;
  waiting: readonly string[];
  messages: readonly string[];
  now?: number;
}): string {
  const L: string[] = [];
  if (opts.context) L.push(opts.context, "");
  L.push("# Right now (still running; it has not returned yet)");
  L.push(`request: ${opts.request}`);
  if (opts.owner) L.push(`that is for ${opts.owner}, who is waiting for it; the message below is from someone else`);
  L.push(`doing: ${opts.tool.name}${opts.tool.args ? ` ${opts.tool.args}` : ""}, for ${Math.round(((opts.now ?? Date.now()) - opts.tool.since) / 1000)}s so far`);
  if (opts.waiting.length > 0) L.push(`already waiting for afterwards: ${opts.waiting.map(firstLine).join(" / ")}`);
  L.push("", opts.messages.length > 1 ? "# Just said (oldest first; one decision for all of them, latest intent wins)" : "# Just said", ...opts.messages);
  return L.join("\n");
}

const firstLine = (m: string): string => (m.split("\n")[0] ?? "").trim();

/** What a player typed, without the channel tag, their name and the routing note. */
function typed(message: string): string {
  return firstLine(message).replace(/^\[[^\]]*\]\s*/, "").replace(/^<[^>]*>\s*/, "");
}

const INFO_QUESTION = /^(?:(?:hey|yo|hi|so|and|btw|wait)[\s,]+)*(?:what|whats|how|hows|where|wheres|who|whos|when|why|which|are|is|r u|do|does|did|have|has|got|any)\b/i;
/** "how about you grab some coal" / "why don't you ..." ask for work. */
const REQUEST_QUESTION = /^(?:how about|what about|why (?:don'?t|not))\b/i;

/** A question whose whole answer is something said ("how far?", "what are you up to"). "can you grab coal?" is not one. */
export function asksForInfo(message: string, botNames: readonly string[] = []): boolean {
  let t = typed(message).trim();
  for (const n of botNames) if (t.toLowerCase().startsWith(n.toLowerCase())) t = t.slice(n.length).replace(/^[\s,:!]+/, "");
  return INFO_QUESTION.test(t) && !REQUEST_QUESTION.test(t);
}

/** Someone in trouble: the one reason to leave another player's request halfway. */
const URGENT = /\b(?:help|sos|creepers?|dying|die|died|attack(?:ed|ing)?|drowning|lava|hurry|quick(?:ly)?|asap|emergency|right now|low hp|low health|save me|watch out|behind you|run)\b/i;
export function soundsUrgent(message: string): boolean {
  return URGENT.test(typed(message));
}

/**
 * Turn what the session did into what happens to the message.
 * `soft` = un-named chat that may not be for the bot, where silence is a valid answer.
 * `question` = it only asked for information, so whatever was said is the answer ("still on my way" is no promise).
 */
export function resolveMidAction(r: { decision: MidActionDecision | null; said: readonly string[]; completed: boolean; soft: boolean; question?: boolean }): MidActionOutcome {
  if (r.decision) return r.decision;
  // "sure" / "on it" with no decision promises work nobody recorded: keep the message so it does happen.
  if (r.said.some((s) => r.question || !looksLikeAck(s))) return "answered";
  if (r.said.length > 0) return "later";
  return r.completed && r.soft ? "ignored" : "unresolved";
}

/** A message that waited: what was decided, what was running, what the player has heard, and what became of it since. */
export interface Waited {
  decision: MidActionDecision | null;
  running: string;
  said: string[];
  /** Exactly what is still to do, when the model put it in words (doAfter). */
  todo?: string;
  /** now: another player asked for what was dropped. */
  droppedFor?: string;
  /** A player said stop while it waited. */
  stopped?: boolean;
}

/** Note added to a message that waited, for the ordinary task that then handles it. */
export function midActionNote(w: Waited, where?: string): string {
  const todo = w.todo ? ` Still to do: "${w.todo}".` : "";
  if (w.stopped) return `(This was waiting for after "${w.running}", but then a player said stop. Don't do it unless they ask again.)`;
  const told = w.said.length > 0 ? ` You already answered them: "${w.said.join(" / ")}". Don't acknowledge again; do it, then tell them how it went.` : "";
  if (w.decision === "now") {
    const other = w.droppedFor ? ` ${w.droppedFor} is still waiting for that: go back to it afterwards, or tell them.` : "";
    return `(You were busy with "${w.running}" and stopped halfway because of this message, so that is NOT finished. If they only changed how to do it, carry on with it the new way; otherwise leave it.${other}${told})`;
  }
  return `(This came in while you were busy with "${w.running}". That is over now and this has NOT been done yet, so it's this one's turn.${todo}${where ? ` When they asked, ${where}; go there if you can't see them.` : ""}${told})`;
}

export interface MidActionHooks {
  /** Why dropping the running action is not OK (someone else is waiting for it), or null. Only the first try is refused. */
  objection?: () => string | null;
  /** Send this to the player on the channel they used, through the say / whisper spec (which reports it to `onSaid`). */
  reply: (text: string) => Promise<void>;
  /** The one decision. Called before the reply goes out, so "now" stops the body without waiting for chat pacing. */
  onDecision: (d: MidActionDecision) => void;
  onSaid: (text: string) => void;
  /** The decision has been carried out: nothing is left for this session to do. */
  onDone: () => void;
}

const REPLY_HINT = "one short casual line to the player, sent for you";
const SURFACES = { claude: true } as SkillSpec["surfaces"];

/** The session's tools: talk, look, decide. */
export function midActionSpecs(hooks: MidActionHooks): SkillSpec[] {
  let decided = false;
  let spoke = false;
  let objected = false;
  const decide = (d: MidActionDecision, done: string) => async (_bot: Bot, args: unknown): Promise<SkillResult> => {
    if (decided) return { ok: false, message: "you already decided; end your turn" };
    const objection = d === "now" && !objected ? (hooks.objection?.() ?? null) : null;
    if (objection) {
      objected = true;
      return { ok: false, message: objection };
    }
    decided = true;
    hooks.onDecision(d);
    const text = (args as { reply?: string }).reply?.trim();
    if (text && !spoke) await hooks.reply(text);
    hooks.onDone();
    return { ok: true, message: `${done} End your turn.` };
  };
  const reply = z.string().min(1).max(200).describe(REPLY_HINT);
  return [
    ...talkOnlySpecs((text) => {
      spoke = true;
      hooks.onSaid(text);
    }),
    {
      name: "doAfter",
      description: "Do what they asked as soon as the current action is over. Sends your reply; don't also call say.",
      schema: { reply },
      run: decide("later", "It will be done right after the current action."),
      surfaces: SURFACES,
    },
    {
      name: "switchNow",
      description: "Stop the current action now and deal with their message instead. Sends your reply; don't also call say.",
      schema: { reply },
      run: decide("now", "The current action is stopping and their message is next."),
      surfaces: SURFACES,
    },
  ];
}

export function buildMidActionServer(bot: Bot, specs: SkillSpec[]): { server: McpSdkServerConfigWithInstance; allowedTools: string[] } {
  return { server: toClaudeMcpServer(MCP_SERVER_NAME, bot, specs), allowedTools: allowedToolNamesFor(specs) };
}

/**
 * The ordinary task's version of doAfter, for a request that comes in while a background job runs. Without it "sure,
 * after the logs" was only a promise: nothing remembered it, and the next task believed it had been kept.
 */
export function doAfterSpec(run: (args: { request: string; reply: string }) => Promise<SkillResult>): SkillSpec {
  return {
    name: "doAfter",
    description:
      "Put a request on hold until the job that is running now is over; you then get it back as a new message. For when they want both, or a different player asks. Sends your reply; don't also call say.",
    schema: {
      request: z.string().min(1).max(300).describe("what to do then, complete and with names: 'give Alex 3 bread'"),
      reply: z.string().min(1).max(200).describe(REPLY_HINT),
    },
    run: (_bot, args) => run(args as { request: string; reply: string }),
    surfaces: SURFACES,
  };
}
