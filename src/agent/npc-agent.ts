/**
 * Per-bot agent shell.
 *
 * `NpcAgent` owns one `AgentBackend` (the swappable LLM seam) and is otherwise
 * a thin adapter between the chat layer and that backend:
 *  - `pushChat(event, decision)` formats the chat into a user message and hands
 *    it to the backend (dropping it while the backend is rate-limited). A bare
 *    "stop" command while the Claude backend is mid-event halts movement and
 *    interrupts the event first, so the player isn't ignored until a long
 *    build finishes (deterministic middleware, no LLM call needed to stop).
 *  - The 7 dashboard getters delegate straight to the backend's
 *    `BackendObservability` surface.
 *
 * Which backend is constructed is decided here from `botConfig.backend`:
 * `"claude"` (default) → `ClaudeBackend`; `"local"` → `LocalBackend`;
 * `"hybrid"` → `HybridBackend` (Claude plans / Qwen executes). The per-bot
 * registry (`registerAgent` / `getAgent`) and the `pushChat` entry point are
 * unchanged from the previous SDK-only design.
 */

import type { Bot } from "mineflayer";
import { eventLimiterFor, noteExternalChat, roleEventLimiterFor } from "../jobs/ledger.js";
import { getJobRunner } from "../jobs/registry.js";
import { getRole } from "../role/registry.js";
import { recordConversation } from "../memory/conversation-log.js";
import {
  isStopCommand,
  type ChatEvent,
  type RouteMatch,
} from "../orchestrator/chat-router.js";
import { runSkill } from "../skills/harness.js";
import { stop } from "../skills/index.js";
import type { BotConfig } from "../types.js";
import { ClaudeBackend } from "./backend/claude-backend.js";
import { HybridBackend } from "./backend/hybrid-backend.js";
import { LocalBackend } from "./backend/local-backend.js";
import type {
  AgentBackend,
  LastTurnError,
  RateLimitInfo,
  SessionUsage,
  TurnUsage,
  WindowStats,
} from "./backend/types.js";

// Re-export the usage / rate-limit types from their new home so existing
// importers (notably src/observability/snapshot.ts) keep resolving them here.
export type {
  LastTurnError,
  RateLimitInfo,
  SessionUsage,
  TurnUsage,
  WindowStats,
} from "./backend/types.js";

export interface NpcAgentOptions {
  bot: Bot;
  botConfig: BotConfig;
}

export class NpcAgent {
  private readonly backend: AgentBackend;

  constructor(private readonly opts: NpcAgentOptions) {
    const { bot, botConfig } = opts;
    switch (botConfig.backend) {
      case "local":
        this.backend = new LocalBackend({ bot, botConfig });
        break;
      case "hybrid":
        this.backend = new HybridBackend({ bot, botConfig });
        break;
      default:
        this.backend = new ClaudeBackend({ bot, botConfig });
    }
  }

  pushChat(event: ChatEvent, decision: RouteMatch): void {
    // A real player message resets the job-loop guards (failure ledger, synthetic-event cap).
    noteExternalChat(this.opts.bot.username);
    if (this.backend.isRateLimited()) {
      console.log(
        `[${this.opts.bot.username}] cooldown active (~${this.backend.getCooldownRemainingMinutes()} min); dropping chat from ${event.sender}`,
      );
      return;
    }
    // Disk-backed conversation log: the next fresh task session reads it back.
    void recordConversation(this.opts.bot.username, {
      kind: "player",
      who: event.sender,
      channel: event.channel,
      text: event.message,
    });
    const interrupted = this.maybeInterrupt(event, decision);
    this.backend.pushUserMessage(formatUserMessage(event, decision, interrupted));
  }

  /**
   * Player said "stop" while the bot is mid-task: halt movement / cancellable
   * skills right now and abort the in-flight agent event. The stop message is
   * still pushed afterwards so the model acknowledges it. Only the Claude
   * backend supports interruption; others keep the event-hooks side-channel.
   */
  private maybeInterrupt(event: ChatEvent, decision: RouteMatch): boolean {
    const { bot } = this.opts;
    // An un-named line that only routed because its sender is the job's requester ("wait", "stop that" said to a
    // friend) must NOT cancel the job or interrupt a task (review M2). Name-addressed, whisper, follow-up and
    // continuation routes keep working; Haiku still sees the message and can call `stop` if it was meant for it.
    const stopCmd = decision.reason !== "job-requester" && isStopCommand(bot.username, event.message);
    // v2: a running job is "in the middle of a task" even when no Haiku event is.
    const job = getJobRunner(bot.username);
    const stopsJob = job?.isRunning() === true && stopCmd;
    if (stopCmd) getRole(bot.username)?.noteStop();
    if (stopsJob) {
      console.log(`[${bot.username}] stop command from ${event.sender} — cancelling the running job`);
      void job!.cancel(`${event.sender} said stop`);
      void runSkill(bot, "stop", undefined, () => stop(bot));
    }
    if (!(this.backend instanceof ClaudeBackend)) return stopsJob;
    if (stopCmd) this.backend.releaseHeld();
    if (!this.backend.isBusy() || !stopCmd) return stopsJob;
    console.log(`[${bot.username}] stop command from ${event.sender} — halting and interrupting current event`);
    void runSkill(bot, "stop", undefined, () => stop(bot));
    void this.backend.interruptCurrentEvent();
    return true;
  }

  /**
   * Queue a synthetic orchestrator event (a `[job finished]` / `[job failed]`
   * line from the job runner) as a normal task, so the model decides what to
   * tell the player. Dropped while rate-limited, or beyond 3 per 10 minutes (loop guard).
   */
  pushJobEvent(text: string): void {
    if (this.backend.isRateLimited()) {
      console.log(`[${this.opts.bot.username}] cooldown active; dropping job event`);
      return;
    }
    if (!eventLimiterFor(this.opts.bot.username).allow()) {
      console.warn(`[${this.opts.bot.username}] job event cap reached (3 per 10 min); dropping: ${text.slice(0, 120)}`);
      return;
    }
    this.backend.pushUserMessage(text);
  }

  /**
   * Queue a `[role]` / `[noticed]` line from the standing role. Same path as a job event but with its own cap, so
   * neither can crowd out the other.
   */
  pushRoleEvent(text: string): void {
    if (this.backend.isRateLimited()) return;
    if (!roleEventLimiterFor(this.opts.bot.username).allow()) {
      console.warn(`[${this.opts.bot.username}] role event cap reached; dropping: ${text.slice(0, 120)}`);
      return;
    }
    this.backend.pushUserMessage(text);
  }

  /** A task is in flight (only the Claude backend can tell). */
  isBusy(): boolean {
    return this.backend instanceof ClaudeBackend && this.backend.isBusy();
  }

  isRateLimited(): boolean {
    return this.backend.isRateLimited();
  }

  getSessionUsage(): SessionUsage {
    return this.backend.getSessionUsage();
  }

  getLastTurnUsage(): TurnUsage | null {
    return this.backend.getLastTurnUsage();
  }

  getRateLimitInfo(): RateLimitInfo | null {
    return this.backend.getRateLimitInfo();
  }

  getCooldownRemainingMinutes(): number {
    return this.backend.getCooldownRemainingMinutes();
  }

  getLastTurnError(): LastTurnError | null {
    return this.backend.getLastTurnError();
  }

  getWindowStats(): WindowStats {
    return this.backend.getWindowStats();
  }

  async stop(): Promise<void> {
    await this.backend.stop();
  }
}

/**
 * Turn a routed chat into the model's user message. Kept short and literal —
 * the system prompt explains the format once. The routing note tells the model
 * *why* it's seeing this, which matters for un-named routes where silence is
 * a valid answer.
 */
export function formatUserMessage(event: ChatEvent, decision: RouteMatch, interrupted: boolean): string {
  const header =
    decision.channel === "whisper"
      ? `[whisper from ${event.sender}] ${event.message}`
      : `[public chat] <${event.sender}> ${event.message}`;
  const reply =
    decision.channel === "whisper" ? `reply with whisper to ${event.sender}` : "reply with say";
  const notes: string[] = [];
  switch (decision.reason) {
    case "name-mention":
      notes.push(`they said your name; ${reply}`);
      break;
    case "all-mention":
      notes.push(`sent to @all (every bot); ${reply}`);
      break;
    case "whisper":
      notes.push(reply);
      break;
    case "continuation":
      notes.push(`they're answering your question — ${reply} and act on it (don't wait to be named again)`);
      break;
    case "follow-up":
      notes.push(
        `not named — you were just talking with them. If it's clearly not meant for you, end your turn without calling any tool; otherwise ${reply}`,
      );
      break;
    case "job-requester":
      notes.push(
        `not named — this player is working with you (your job is running for them), but their un-named chat may be addressed to someone else. If it isn't clearly for you, end your turn without calling any tool; if it is (a request, a question for you, or telling you to stop), ${reply}`,
      );
      break;
  }
  if (interrupted) {
    notes.push("you were in the middle of a task and it has been stopped — confirm briefly, don't resume unless asked");
  }
  return `${header}\n(${notes.join(". ")}.)`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-bot registry (same pattern as state + chat-router)
// ─────────────────────────────────────────────────────────────────────────────

const agents = new Map<string, NpcAgent>();

export function registerAgent(username: string, agent: NpcAgent): void {
  const existing = agents.get(username);
  if (existing) void existing.stop();
  agents.set(username, agent);
}

export async function unregisterAgent(username: string): Promise<void> {
  const existing = agents.get(username);
  if (!existing) return;
  agents.delete(username);
  await existing.stop();
}

export function getAgent(username: string): NpcAgent | null {
  return agents.get(username) ?? null;
}
