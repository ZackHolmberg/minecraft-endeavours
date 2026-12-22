/**
 * Claude-facing view of the skill layer.
 *
 * The skill definitions (name / description / zod shape / dispatch) now live in
 * the neutral registry (`src/skills/registry.ts`). This module is the thin
 * Claude adapter over that registry: it filters to the `claude` surface (all 36
 * today, preserving the current behavior), builds the per-bot MCP server via
 * `toClaudeMcpServer`, and exposes the fully-qualified allowed-tool names.
 *
 * Two Claude-side wrappers sit between the SDK and `spec.run`:
 *  - **Repeat-failure guard.** Weaker models (Haiku) will happily re-issue the
 *    exact same failing call over and over. Per player message, an identical
 *    call (same tool + same args) that already failed `MAX_IDENTICAL_FAILURES`
 *    times is refused without executing, with a message steering the model to
 *    change approach or tell the player. Once total failures cross
 *    `FAILURE_NUDGE_THRESHOLD`, every further failure carries a "consider
 *    stopping" nudge. The backend resets the guard at each event boundary
 *    (`resetFailureGuard`). Deterministic middleware — no LLM judgment needed
 *    to notice a loop.
 *  - **Follow-up routing + conversation log.** Every successful `say` /
 *    `whisper` opens the chat router's short follow-up window for the player
 *    spoken to, so "thanks" / "now make planks" route back without a name
 *    mention, and is appended to the disk-backed conversation log that each
 *    fresh per-task session reads back.
 *
 * The SDK auto-namespaces these names to `mcp__minecraft-skills__<tool>`;
 * the agent's `allowedTools` list uses that fully-qualified form.
 */

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { Bot } from "mineflayer";
import { jobLabel } from "../jobs/describe.js";
import { getJobRunner } from "../jobs/registry.js";
import { getRole } from "../role/registry.js";
import { shouldCancelJobFor } from "../jobs/tools.js";
import type { Job } from "../jobs/types.js";
import { recordConversation } from "../memory/conversation-log.js";
import { markReply, recordEvent, summarizeArgs } from "../observability/telemetry.js";
import {
  getCurrentConversationPartner,
  noteBotRepliedTo,
} from "../orchestrator/chat-router.js";
import { SKILL_SPECS, type SkillSpec } from "../skills/registry.js";
import type { SkillResult } from "../skills/types.js";
import { toClaudeMcpServer } from "./backend/adapters.js";
import { isRedundantAck, withQuickAck } from "./quick-ack.js";

export const MCP_SERVER_NAME = "minecraft-skills";

const CLAUDE_SPECS = SKILL_SPECS.filter((s) => s.surfaces.claude);

/** Identical failing calls allowed per event before the guard refuses them. */
const MAX_IDENTICAL_FAILURES = 2;
/** Total failures per event after which each failure carries a stop-and-report nudge. */
const FAILURE_NUDGE_THRESHOLD = 6;
/** Read-only / conversational skills — never worth refusing. */
const GUARD_EXEMPT = new Set([
  "say",
  "whisper",
  "observeSurroundings",
  "checkInventory",
  "stop",
  "setTaskQueue",
  "advanceTaskQueue",
  "cancelJob",
  "doAfter",
]);

interface FailureRecord {
  count: number;
  lastMessage: string;
}

class FailureGuard {
  private readonly byCall = new Map<string, FailureRecord>();
  private totalFailures = 0;

  reset(): void {
    this.byCall.clear();
    this.totalFailures = 0;
  }

  /** Non-null when this exact call has already failed too often this event. */
  refusal(name: string, key: string): string | null {
    const rec = this.byCall.get(key);
    if (!rec || rec.count < MAX_IDENTICAL_FAILURES) return null;
    return `not retried: this exact ${name} call already failed ${rec.count} times for this request (last error: ${rec.lastMessage}). Retrying it unchanged won't work — change the target / position / approach, or tell the player what's blocking you.`;
  }

  /** Record the outcome; returns the (possibly nudged) result to hand back. */
  record(key: string, result: SkillResult): SkillResult {
    if (result.ok) {
      this.byCall.delete(key);
      return result;
    }
    const rec = this.byCall.get(key) ?? { count: 0, lastMessage: "" };
    rec.count += 1;
    rec.lastMessage = result.message;
    this.byCall.set(key, rec);
    this.totalFailures += 1;
    if (this.totalFailures < FAILURE_NUDGE_THRESHOLD) return result;
    return {
      ...result,
      message: `${result.message} (${this.totalFailures} failed actions on this request so far — if you aren't making progress, stop and tell the player what's wrong.)`,
    };
  }
}

const guards = new Map<string, FailureGuard>();

function guardFor(botUsername: string): FailureGuard {
  let g = guards.get(botUsername);
  if (!g) {
    g = new FailureGuard();
    guards.set(botUsername, g);
  }
  return g;
}

/** Called by the backend at each event boundary (one player message = one event). */
export function resetFailureGuard(botUsername: string): void {
  guards.get(botUsername)?.reset();
}

/** JSON with sorted object keys, so `{a,b}` and `{b,a}` key identically. */
function stableKey(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return v;
  }) ?? "";
}

/**
 * v2: while a job runs, any non-read-only tool call is a new instruction from
 * the player's point of view (see JOB_EXEMPT_TOOLS): cancel the job first (and
 * wait for its in-flight step to wind down so two skills never fight), then run
 * the tool. The result says so, so the model doesn't think the job still runs.
 */
async function withJobAutoCancel(
  spec: SkillSpec,
  bot: Bot,
  run: () => Promise<SkillResult>,
): Promise<SkillResult> {
  const runner = getJobRunner(bot.username);
  if (spec.name === "stop") getRole(bot.username)?.noteStop();
  if (!runner || !shouldCancelJobFor(spec.name, runner.isRunning())) return run();
  if (runner.isChoreRunning()) {
    // the bot's own chore, which nobody asked about: make way quietly (the role resumes by itself afterwards)
    await runner.cancel(`making way for ${spec.name}`);
    return run();
  }
  const goals = runner.current() ? jobLabel(runner.current()!) : "?";
  console.log(`[${bot.username}] ${spec.name} while a job runs — cancelling job (${goals})`);
  await runner.cancel(`superseded by ${spec.name}`);
  const result = await run();
  return spec.name === "stop"
    ? result
    : { ...result, message: `(your running job "${goals}" was cancelled because you started something else) ${result.message}` };
}

/** Job starters that replace whatever job is running. */
const JOB_LAUNCHERS: ReadonlySet<string> = new Set(["achieve", "build", "pixelArt", "surviveNight", "find", "followPlayer"]);
/** Never worth refusing: getting out of trouble, stopping. */
const URGENT_TOOLS: ReadonlySet<string> = new Set(["stop", "flee", "attack", "eat"]);

/** Who the running task is for (the players whose messages it answers). */
const taskAskers = new Map<string, readonly string[]>();
export function setTaskAskers(botUsername: string, players: readonly string[]): void {
  taskAskers.set(botUsername, players);
}

/**
 * A job a player is waiting for must not vanish because something else was asked: "give me bread" and, a moment later,
 * someone else's "give me torches" used to cancel the bread without a word. So starting another job, or (when a
 * different player asks) anything else that would cancel it, is refused until the model decides: doAfter keeps both,
 * cancelJob says the old one is off. A follow has no end to wait for and is still simply replaced.
 */
export function jobGuardRefusal(tool: string, job: Job | null, askers: readonly string[]): string | null {
  if (!job || job.status !== "running" || job.chore || job.kind === "follow" || URGENT_TOOLS.has(tool)) return null;
  const owner = job.deliverTo ?? job.requestedBy;
  const byOther = !!owner && askers.length > 0 && !askers.includes(owner);
  if (!JOB_LAUNCHERS.has(tool) && !(byOther && shouldCancelJobFor(tool, true))) return null;
  return (
    `not started: you're still busy with "${jobLabel(job)}"${owner ? ` for ${owner}` : ""}, and this would throw that away. ` +
    `Both wanted${byOther ? " (it is someone else asking now, so normally yes)" : ""}: call doAfter and end your turn. Only if they want this INSTEAD: cancelJob, then call ${tool} again.`
  );
}

/** A tool call of the bot's task session that hasn't returned yet (jobs and mid-action sessions aren't in here). */
export interface InFlightTool {
  name: string;
  /** Short args summary. */
  args: string;
  since: number;
}

const inFlight = new Map<string, InFlightTool>();

/** What the task session is blocked on right now, if anything. Includes read-only tools (planRoute), unlike currentTool. */
export function inFlightTool(botUsername: string): InFlightTool | null {
  return inFlight.get(botUsername) ?? null;
}

async function trackInFlight(spec: SkillSpec, bot: Bot, args: unknown, run: () => Promise<SkillResult>): Promise<SkillResult> {
  if (spec.name === "say" || spec.name === "whisper") return run();
  const mine: InFlightTool = { name: spec.name, args: summarizeArgs(args), since: Date.now() };
  inFlight.set(bot.username, mine);
  try {
    return await run();
  } finally {
    // an abandoned call of a closed session can end after the next one began
    if (inFlight.get(bot.username) === mine) inFlight.delete(bot.username);
  }
}

function wrapSpec(spec: SkillSpec, sideReply = false): SkillSpec {
  const run = async (bot: Bot, args: unknown): Promise<SkillResult> => {
    const refusal = sideReply ? null : jobGuardRefusal(spec.name, getJobRunner(bot.username)?.current() ?? null, taskAskers.get(bot.username) ?? []);
    if (refusal) {
      console.log(`[${bot.username}] ✗ ${spec.name}: ${refusal.slice(0, 120)}`);
      return { ok: false, message: refusal };
    }
    return withJobAutoCancel(spec, bot, () => runWrapped(spec, bot, args, sideReply));
  };
  return { ...spec, run: sideReply ? run : (bot, args) => trackInFlight(spec, bot, args, () => run(bot, args)) };
}

async function runWrapped(spec: SkillSpec, bot: Bot, args: unknown, sideReply = false): Promise<SkillResult> {
  if (spec.name === "say" || spec.name === "whisper") {
    const text = (args as { message?: unknown } | undefined)?.message;
    if (!sideReply && typeof text === "string" && isRedundantAck(bot.username, text)) {
      markReply(bot.username);
      return { ok: true, message: "they already heard an acknowledgement from you; not repeating it" };
    }
    const result = await spec.run(bot, args);
    if (result.ok) {
      // A mid-action session answers a different message than the main task; it must not count as the task's reply
      // (that would suppress the silent-turn nudge if the main task then ends mute).
      if (!sideReply) markReply(bot.username);
      const target =
        spec.name === "whisper"
          ? (args as { player?: string } | undefined)?.player
          : getCurrentConversationPartner(bot.username);
      if (target) noteBotRepliedTo(bot.username, target);
      const st = result.state as { sent?: string; duplicate?: boolean } | undefined;
      const sent = st?.duplicate ? undefined : st?.sent;
      if (sent) {
        void recordConversation(bot.username, {
          kind: "bot",
          who: bot.username,
          channel: spec.name === "whisper" ? "whisper" : "chat",
          ...(spec.name === "whisper" && target ? { to: target } : {}),
          text: sent,
        });
      }
    }
    return result;
  }
  if (GUARD_EXEMPT.has(spec.name)) return spec.run(bot, args);

  const guard = guardFor(bot.username);
  const key = `${spec.name}:${stableKey(args)}`;
  const refusal = guard.refusal(spec.name, key);
  if (refusal) {
    console.log(`[${bot.username}] ✗ ${spec.name}: repeat-failure guard refused identical retry`);
    recordEvent(bot.username, { kind: "guard_refusal", tool: spec.name, args: summarizeArgs(args) });
    return { ok: false, message: refusal };
  }
  return guard.record(key, await withQuickAck(bot, spec.name, () => spec.run(bot, args)));
}

/** Fully-qualified allowed-tool names for an arbitrary spec subset. */
export function allowedToolNamesFor(specs: SkillSpec[]): string[] {
  return specs.map((s) => `mcp__${MCP_SERVER_NAME}__${s.name}`);
}

/**
 * One session's right to use its tools. Revoked when the session is closed: its process lives on for a moment (~2 s)
 * and could still ask for another action while the next task already drives the bot.
 */
export interface ToolGate {
  open: boolean;
}

function gated(spec: SkillSpec, gate: ToolGate | undefined): SkillSpec {
  if (!gate) return spec;
  return {
    ...spec,
    run: async (bot, args) => (gate.open ? spec.run(bot, args) : { ok: false, message: "this task is over; end your turn" }),
  };
}

/** Build the per-bot MCP server exposing an arbitrary spec subset. */
export function buildSkillsServerFor(
  bot: Bot,
  specs: SkillSpec[],
  gate?: ToolGate,
): McpSdkServerConfigWithInstance {
  return toClaudeMcpServer(MCP_SERVER_NAME, bot, specs.map((sp) => gated(wrapSpec(sp), gate)));
}

// Defaults: the full Claude surface (all 36), preserving today's behavior.
export const ALLOWED_TOOL_NAMES: readonly string[] = allowedToolNamesFor(CLAUDE_SPECS);

/** The full Claude surface, plus tools that belong to the session itself (doAfter). */
export function buildSkillsServer(bot: Bot, gate?: ToolGate, extra: SkillSpec[] = []): McpSdkServerConfigWithInstance {
  return buildSkillsServerFor(bot, [...CLAUDE_SPECS, ...extra], gate);
}

/** Say something as the running task's reply, on the channel the player used. Returns what was sent. */
export async function speakTo(bot: Bot, text: string, whisperTo: string | null): Promise<string | null> {
  const spec = wrapSpec(CLAUDE_SPECS.find((s) => s.name === (whisperTo ? "whisper" : "say"))!);
  const r = await spec.run(bot, whisperTo ? { player: whisperTo, message: text } : { message: text });
  return r.ok ? ((r.state as { sent?: string } | undefined)?.sent ?? null) : null;
}

/** The real tools a mid-action session gets (mid-action.ts): it may talk and look, never act. */
const TALK_ONLY_TOOLS: ReadonlySet<string> = new Set(["say", "whisper", "inspect"]);

/** `onSaid` fires with the text after each successful say / whisper. What is said here is not the main task's reply. */
export function talkOnlySpecs(onSaid: (text: string) => void): SkillSpec[] {
  return CLAUDE_SPECS.filter((s) => TALK_ONLY_TOOLS.has(s.name)).map((spec) => {
    const wrapped = wrapSpec(spec, true);
    return {
      ...wrapped,
      run: async (bot, args) => {
        const r = await wrapped.run(bot, args);
        const sent = (r.state as { sent?: string } | undefined)?.sent;
        if (r.ok && spec.name !== "inspect" && sent) onSaid(sent);
        return r;
      },
    };
  });
}
