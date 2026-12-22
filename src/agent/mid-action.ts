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
- "come here" or "follow me" on its own → switchNow. "wait, also ..." is an addition → doAfter.
- If a different player than the one you're working for wants something that conflicts and isn't urgent → doAfter.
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
  waiting: readonly string[];
  messages: readonly string[];
  now?: number;
}): string {
  const L: string[] = [];
  if (opts.context) L.push(opts.context, "");
  L.push("# Right now (still running; it has not returned yet)");
  L.push(`request: ${opts.request}`);
  L.push(`doing: ${opts.tool.name}${opts.tool.args ? ` ${opts.tool.args}` : ""}, for ${Math.round(((opts.now ?? Date.now()) - opts.tool.since) / 1000)}s so far`);
  if (opts.waiting.length > 0) L.push(`already waiting for afterwards: ${opts.waiting.map(firstLine).join(" / ")}`);
  L.push("", opts.messages.length > 1 ? "# Just said (oldest first; one decision for all of them, latest intent wins)" : "# Just said", ...opts.messages);
  return L.join("\n");
}

const firstLine = (m: string): string => (m.split("\n")[0] ?? "").trim();

/**
 * Turn what the session did into what happens to the message.
 * `soft` = un-named chat that may not be for the bot, where silence is a valid answer.
 */
export function resolveMidAction(r: { decision: MidActionDecision | null; said: readonly string[]; completed: boolean; soft: boolean }): MidActionOutcome {
  if (r.decision) return r.decision;
  // "sure" / "on it" with no decision promises work nobody recorded: keep the message so it does happen.
  if (r.said.some((s) => !looksLikeAck(s))) return "answered";
  if (r.said.length > 0) return "later";
  return r.completed && r.soft ? "ignored" : "unresolved";
}

/** Note added to a message that a mid-action session looked at, for the ordinary task that then handles it. */
export function midActionNote(outcome: MidActionDecision, running: string, said: readonly string[]): string {
  const told = said.length > 0 ? ` You already answered them: "${said.join(" / ")}". Don't acknowledge again; do it, then tell them how it went.` : "";
  return outcome === "now"
    ? `(You were busy with "${running}" and stopped halfway because of this message, so that is NOT finished. If they only changed how to do it, carry on with it the new way; otherwise leave it.${told})`
    : `(This came in while you were busy with "${running}". That is over now, so it's this one's turn.${told})`;
}

export interface MidActionHooks {
  /** Send this to the player on the channel they used, through the say / whisper spec (which reports it to `onSaid`). */
  reply: (text: string) => Promise<void>;
  /** The one decision. Called before the reply goes out, so "now" stops the body without waiting for chat pacing. */
  onDecision: (d: MidActionDecision) => void;
  onSaid: (text: string) => void;
  /** The decision has been carried out: nothing is left for this session to do. */
  onDone: () => void;
}

const SURFACES = { claude: true } as SkillSpec["surfaces"];

/** The session's tools: talk, look, decide. */
export function midActionSpecs(hooks: MidActionHooks): SkillSpec[] {
  let decided = false;
  let spoke = false;
  const decide = (d: MidActionDecision, done: string) => async (_bot: Bot, args: unknown): Promise<SkillResult> => {
    if (decided) return { ok: false, message: "you already decided; end your turn" };
    decided = true;
    hooks.onDecision(d);
    const text = (args as { reply?: string }).reply?.trim();
    if (text && !spoke) await hooks.reply(text);
    hooks.onDone();
    return { ok: true, message: `${done} End your turn.` };
  };
  const reply = z.string().min(1).max(200).describe("one short casual line to the player, sent for you");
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
