import type { Bot } from "mineflayer";
import { recordEvent } from "../observability/telemetry.js";
import type { SkillResult } from "./types.js";

/** The server's limit for one chat packet (a command included); longer lines are cut by the server. */
const MAX_CHAT_LEN = 256;
/** A long message goes out as at most this many lines; anything past them is cut (and reported to the model). */
const MAX_CHAT_PARTS = 3;
/**
 * Minimum gap between outgoing lines. Vanilla/Paper kicks for spam at ~10
 * rapid messages, and back-to-back lines read as robotic anyway.
 */
const MIN_CHAT_GAP_MS = 700;
/** Identical line repeated within this window is dropped (model double-send). */
const DUPLICATE_WINDOW_MS = 10_000;

/**
 * Tool names must not reach players: seen live, "Want me to lead you out with goTo?". The registry hands its names
 * over at load ({@link setChatGuardToolNames}). A name with a capital inside (goTo, planRoute) is caught as a whole
 * word in any case; a plain-word name (inspect, build, find, stop) only when it reads as code, i.e. in backticks or
 * directly followed by "(" or "{", so ordinary talk ("I'll build it", "find you") passes.
 */
let toolNamePatterns: Array<{ name: string; re: RegExp }> = [];

export function setChatGuardToolNames(names: readonly string[]): void {
  toolNamePatterns = names.map((name) => {
    const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = /[A-Z]/.test(name) ? new RegExp(`\\b${n}\\b`, "i") : new RegExp(`\`${n}\`|\\b${n}[({]`, "i");
    return { name, re };
  });
}

/** The first tool name a chat line mentions, or null. Pure apart from the registered names; exported for tests. */
export function toolNameIn(text: string): string | null {
  for (const { name, re } of toolNamePatterns) if (re.test(text)) return name;
  return null;
}

const toolNameRefusal = (name: string): string =>
  `refused: players don't know your tool names ("${name}"); say it in plain words, e.g. "want me to lead the way?" instead of naming a tool`;

// bot.chat would execute a leading "/" as a server command.
const SLASH_REFUSAL = "refused: messages can't start with \"/\" (that would run a server command); rephrase without it";

/**
 * A long line that restates one just sent (same words, same numbers) within this window is dropped too. Seen live:
 * "Done, the CH logo is up. Blue background, red C, white H, 15 wide…" then, from a later nudged turn, "The CH logo
 * is finished: blue background, red C, white H, about 15 wide. Want any changes?". Deliberately narrow: both lines
 * need >= NEAR_DUP_MIN_WORDS words, so short replies ("on it", "done, 16 oak logs") are never touched, and every
 * number of the shorter line must reappear, so "16 oak logs" vs "8 oak logs" stays distinct.
 */
const NEAR_DUPLICATE_WINDOW_MS = 120_000;
const NEAR_DUP_MIN_WORDS = 8;
const NEAR_DUP_OVERLAP = 0.7;

function wordSet(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 0));
}

/** True when `a` essentially restates `b` (see NEAR_DUP_*). Pure; exported for tests. */
export function isNearDuplicate(a: string, b: string): boolean {
  const wa = wordSet(a);
  const wb = wordSet(b);
  if (wa.size < NEAR_DUP_MIN_WORDS || wb.size < NEAR_DUP_MIN_WORDS) return false;
  // every number in the shorter line must appear in the longer one
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  for (const w of small) if (/\d/.test(w) && !big.has(w)) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  return shared / Math.min(wa.size, wb.size) >= NEAR_DUP_OVERLAP;
}

/**
 * Bots whose CURRENT task is an orchestrator-generated one (silent-turn nudge, [job ...] report): those run without
 * the player's message in front of them and are where a restated completion line came from. A reply to a real player
 * message may legitimately restate the proposal it confirms ("sure, on it: 5x5 oak house…"), so it is never dropped.
 */
export type NearDupMode = "off" | "nudge" | "report";
const nearDupMode = new Map<string, NearDupMode>();
/**
 * "nudge": the current task is a silent-turn nudge: its line is checked against earlier lines sent by orchestrator
 * tasks (nudge / job report) only. "report": a [job ...] report task: its lines are recorded for that comparison but
 * NEVER dropped, so a job's completion line can't be swallowed (live-polish review L6). "off": a player task; nothing
 * it says is dropped and nothing it said (acks, proposals) is compared against.
 */
export function setNearDuplicateGuard(botUsername: string, mode: NearDupMode): void {
  if (mode === "off") nearDupMode.delete(botUsername);
  else nearDupMode.set(botUsername, mode);
}

const lastSent = new Map<string, { text: string; at: number }>();
const recentSent = new Map<string, Array<{ text: string; at: number; orch: boolean }>>();

/**
 * Split a message into chat lines of at most `limit` characters, breaking after a sentence where one fits, else after
 * a comma, else at a space; only a word longer than a whole line is cut. Before this, a long reply was sliced at 256
 * mid-word (seen live: "...or if you can buil"). Past `maxParts` lines the last one ends in "…". Pure; exported for tests.
 */
export function splitChatLine(
  text: string,
  limit: number = MAX_CHAT_LEN,
  maxParts: number = MAX_CHAT_PARTS,
): { parts: string[]; truncated: boolean } {
  const parts: string[] = [];
  let rest = text.replace(/\s+/g, " ").trim();
  // A break must keep at least a third of the line, so a line never ends after its first few words.
  const min = Math.floor(limit / 3);
  while (rest.length > limit && parts.length < maxParts) {
    const window = rest.slice(0, limit + 1); // a space just past the limit is still a clean break
    const lastBreak = (re: RegExp): number => {
      let at = -1;
      for (const m of window.matchAll(re)) {
        const end = m.index + m[0].length; // the break sits after the punctuation and its space
        if (end - 1 <= limit) at = end;
      }
      return at;
    };
    let cut = lastBreak(/[.!?]["')\]]*\s/g);
    if (cut < min) cut = lastBreak(/[,;:]\s/g);
    if (cut < min) cut = lastBreak(/\s/g);
    if (cut < min) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest.length === 0) return { parts, truncated: false };
  if (parts.length < maxParts) {
    parts.push(rest);
    return { parts, truncated: false };
  }
  const last = parts.pop()!;
  parts.push(last.length < limit ? `${last}…` : `${last.slice(0, limit - 1).trimEnd()}…`);
  return { parts, truncated: true };
}

/** Shared send-side hygiene: suppress exact repeats and wait out the gap since the last line. */
async function prepareLine(bot: Bot, raw: string): Promise<{ sent: string; duplicate: boolean }> {
  const text = raw.replace(/\s+/g, " ").trim();
  const prev = lastSent.get(bot.username);
  const now = Date.now();
  if (prev && prev.text === text && now - prev.at < DUPLICATE_WINDOW_MS) {
    return { sent: text, duplicate: true };
  }
  const recent = (recentSent.get(bot.username) ?? []).filter((r) => now - r.at < NEAR_DUPLICATE_WINDOW_MS);
  const mode = nearDupMode.get(bot.username) ?? "off";
  if (mode === "nudge" && recent.some((r) => r.orch && isNearDuplicate(r.text, text))) {
    recentSent.set(bot.username, recent);
    return { sent: text, duplicate: true };
  }
  recent.push({ text, at: now, orch: mode !== "off" });
  recentSent.set(bot.username, recent.slice(-6));
  if (prev && now - prev.at < MIN_CHAT_GAP_MS) {
    await new Promise((r) => setTimeout(r, MIN_CHAT_GAP_MS - (now - prev.at)));
  }
  lastSent.set(bot.username, { text, at: Date.now() });
  return { sent: text, duplicate: false };
}

/** Send the lines of one message, paced like separate messages; the next message's gap counts from the last line. */
async function sendParts(bot: Bot, text: string, parts: string[], send: (line: string) => void): Promise<void> {
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, MIN_CHAT_GAP_MS));
    send(parts[i]!);
  }
  lastSent.set(bot.username, { text, at: Date.now() });
}

function splitNote(parts: string[], truncated: boolean): string {
  if (truncated) return ` (too long: sent as ${parts.length} lines and the rest was cut; keep replies under ~200 characters)`;
  return parts.length > 1 ? ` (sent as ${parts.length} lines)` : "";
}

export interface SayParams {
  message: string;
}

export async function say(bot: Bot, { message }: SayParams): Promise<SkillResult> {
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: "empty message" };
  }
  if (trimmed.startsWith("/")) return { ok: false, message: SLASH_REFUSAL };
  const tool = toolNameIn(trimmed);
  if (tool) return { ok: false, message: toolNameRefusal(tool) };
  const { sent, duplicate } = await prepareLine(bot, trimmed);
  if (sent.length === 0) return { ok: false, message: "empty message" };
  if (duplicate) return { ok: true, message: `already said "${sent}" just now — not repeating`, state: { sent, duplicate } };
  const { parts, truncated } = splitChatLine(sent);
  await sendParts(bot, sent, parts, (line) => bot.chat(line));
  recordEvent(bot.username, { kind: "chat_out", channel: "say", chars: sent.length });
  const shown = parts.join(" ");
  return {
    ok: true,
    message: `said "${shown}"${splitNote(parts, truncated)}`,
    state: { sent: shown, truncated, lines: parts.length },
  };
}

export interface WhisperParams {
  player: string;
  message: string;
}

export async function whisper(
  bot: Bot,
  { player, message }: WhisperParams,
): Promise<SkillResult> {
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: "empty message" };
  }
  if (trimmed.startsWith("/")) return { ok: false, message: SLASH_REFUSAL };
  const tool = toolNameIn(trimmed);
  if (tool) return { ok: false, message: toolNameRefusal(tool) };
  if (!bot.players[player]) {
    return { ok: false, message: `player "${player}" is not online` };
  }
  const { sent, duplicate } = await prepareLine(bot, trimmed);
  if (sent.length === 0) return { ok: false, message: "empty message" };
  if (duplicate) return { ok: true, message: `already whispered that to ${player} just now — not repeating`, state: { sent, duplicate } };
  // mineflayer sends a whisper as "/tell <player> <text>", which counts toward the same packet limit.
  const { parts, truncated } = splitChatLine(sent, MAX_CHAT_LEN - `/tell ${player} `.length);
  await sendParts(bot, sent, parts, (line) => bot.whisper(player, line));
  recordEvent(bot.username, { kind: "chat_out", channel: "whisper", chars: sent.length });
  const shown = parts.join(" ");
  return {
    ok: true,
    message: `whispered to ${player}: "${shown}"${splitNote(parts, truncated)}`,
    state: { sent: shown, truncated, lines: parts.length },
  };
}
