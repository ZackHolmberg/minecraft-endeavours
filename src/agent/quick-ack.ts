/**
 * Quick acks: when a player's request starts with a slow tool and nothing has been said yet, the bot itself says a
 * short "omw" / "let me check" while the tool runs. The model often calls goTo or planRoute first and talks after,
 * which left players in silence for 6-50 s (measured in the 2026-12-20/21 play sessions).
 *
 * Deterministic, no LLM call. At most one per task, only for tasks a player started, only if the tool is still
 * running after ACK_DELAY_MS (a two-block walk needs no "omw"), and never once the model has spoken. The tool result
 * tells the model what was said; an ack of its own that arrives afterwards (it was written in the same turn as the
 * tool call) is swallowed by `isPureAck`.
 */

import type { Bot } from "mineflayer";
import { recordConversation } from "../memory/conversation-log.js";
import { hasReplied, markReply } from "../observability/telemetry.js";
import { noteBotRepliedTo } from "../orchestrator/chat-router.js";
import { say, whisper } from "../skills/chat.js";
import type { SkillResult } from "../skills/types.js";
import { getBotState } from "../state/index.js";

export const ACK_DELAY_MS = 700;

/** Every line must stay true whatever the tool's target is and however it ends. */
const ACK_LINES: Readonly<Record<string, readonly string[]>> = {
  goTo: ["omw", "on my way", "on it"],
  planRoute: ["one sec, lemme check the way", "hang on, looking for a way", "lemme see, one sec"],
};

interface AckTask {
  player: string;
  whisper: boolean;
  /** What was said, once it was. */
  said: string | null;
  /** The one ack of this task has been used (or is being sent). */
  used: boolean;
}

const tasks = new Map<string, AckTask>();
const lastLine = new Map<string, string>();

/** A task started: who to ack, or null when no player asked for it (job reports, nudges, role events). */
export function beginQuickAckTask(botUsername: string, to: { player: string; route: string } | null): void {
  if (to) tasks.set(botUsername, { player: to.player, whisper: to.route === "whisper", said: null, used: false });
  else tasks.delete(botUsername);
}

export function endQuickAckTask(botUsername: string): void {
  tasks.delete(botUsername);
}

function pickLine(botUsername: string, tool: string): string {
  const lines = ACK_LINES[tool]!.filter((l) => l !== lastLine.get(botUsername));
  const line = lines[Math.floor(Math.random() * lines.length)]!;
  lastLine.set(botUsername, line);
  return line;
}

async function sendAck(bot: Bot, task: AckTask, line: string): Promise<void> {
  const res = task.whisper ? await whisper(bot, { player: task.player, message: line }) : await say(bot, { message: line });
  if (!res.ok || (res.state as { duplicate?: boolean } | undefined)?.duplicate) return;
  task.said = line;
  if (tasks.get(bot.username) === task) markReply(bot.username, { ack: true });
  noteBotRepliedTo(bot.username, task.player);
  console.log(`[${bot.username}] quick ack: "${line}"`);
  void recordConversation(bot.username, {
    kind: "bot",
    who: bot.username,
    channel: task.whisper ? "whisper" : "chat",
    ...(task.whisper ? { to: task.player } : {}),
    text: line,
  });
}

/** Run a tool, acking the player if it turns out to be slow. Passes straight through for every other tool. */
export async function withQuickAck(bot: Bot, tool: string, run: () => Promise<SkillResult>): Promise<SkillResult> {
  const task = tasks.get(bot.username);
  if (!task || task.used || !Object.hasOwn(ACK_LINES, tool)) return run();
  let sending: Promise<void> | null = null;
  const timer = setTimeout(() => {
    if (task.used || tasks.get(bot.username) !== task || hasReplied(bot.username)) return;
    // The player just said stop: "omw" would be the wrong thing to hear.
    if (getBotState(bot.username)?.cancellation.isRequested()) return;
    task.used = true;
    sending = sendAck(bot, task, pickLine(bot.username, tool)).catch((err: unknown) => {
      console.warn(`[${bot.username}] quick ack failed:`, err instanceof Error ? err.message : err);
    });
  }, ACK_DELAY_MS);
  let result: SkillResult;
  try {
    result = await run();
  } finally {
    clearTimeout(timer);
  }
  if (sending) await (sending as Promise<void>);
  if (task.said === null || !sending) return result;
  return { ...result, message: `${result.message} (while this ran you already told them "${task.said}"; tell them the outcome, don't acknowledge again)` };
}

const PURE_ACK =
  /^(?:(?:ok(?:ay)?|k|sure(?: thing)?|yep|yeah|yup|alright|got it|np)[\s,.!]+)*(?:i'?m )?(?:omw|on my way|on it|coming|heading (?:over|there)|be right there|one sec(?:ond)?|hang on|(?:let me|lemme) (?:check|look|see))(?: over| now| to you| there)?[\s.!]*$/i;

/** A line that is nothing but an acknowledgement. Whole-line match, so "omw, watch the creeper" is not one. */
export function isPureAck(text: string): boolean {
  return PURE_ACK.test(text.trim());
}

/** The model's own late ack after ours: true when saying it would only repeat what the player already heard. */
export function isRedundantAck(botUsername: string, text: string): boolean {
  return !!tasks.get(botUsername)?.said && isPureAck(text);
}
