/**
 * Claude Agent SDK backend — the bot's original "brain", now behind the
 * `AgentBackend` seam.
 *
 * Two session modes (`botConfig.session_mode`, default `per_task`):
 *
 *  - **per_task** — disk is the source of truth; the model keeps as little in
 *    its own context as possible. Each task (one routed player message, or
 *    every message that queued up while the previous task ran, coalesced)
 *    gets a FRESH `query()` whose single user message carries the full
 *    deterministic context (`buildAgentContext`: live state, world.json,
 *    task queue, recent actions, disk-backed recent conversation). When the
 *    task's `result` arrives the session is closed. Messages arriving
 *    mid-task are queued, not pushed into the live session: the old
 *    persistent session would also only have processed them after the
 *    current event, so latency is unchanged, but this way they start with
 *    fresh context and there's no push-after-result race. "stop" is
 *    handled by closing the session outright (`Query.close()`), which is
 *    stronger than `interrupt()`.
 *    Prompt caching survives across sessions because the cache keys on the
 *    byte-stable prefix (system prompt + tool defs), not on the session.
 *  - **persistent** — the original design: one long-lived streaming-input
 *    `query()` per bot, conversation in SDK process memory. Still used by
 *    the hybrid planner (`runTurn`), which overrides `systemPrompt`.
 *
 * Common to both, per spikes/SDK_NOTES.md: an async queue of SDKUserMessage
 * feeds each session; no SDK-side persistence (`persistSession: false`).
 *  - Tool execution runs inside the SDK MCP server (`skill-tools.ts`),
 *    not in our for-await loop. The loop is for observability (logging
 *    thinking / tool_use), rate-limit handling, and end-of-turn marking.
 *
 * Haiku-era loop hygiene (the bot runs on Haiku 5.5; see config/bots.yml):
 *  - Standalone bots get a fresh, deterministic world-context block prepended
 *    to every task message (`buildAgentContext`), so the model plans from
 *    real inventory / surroundings without spending a turn on observation.
 *    It lives in the user message, never the system prompt, so the cached
 *    prefix (system prompt + tool defs) stays byte-stable.
 *  - `MAX_TURNS_PER_EVENT` is a real cap (50), not a formality; hitting it
 *    queues one short follow-up so the player hears where things stand
 *    instead of silence. Identical-failing-call loops are cut earlier by the
 *    repeat-failure guard in `skill-tools.ts`, reset here per event.
 *  - `interruptCurrentEvent()` lets the chat layer abort an in-flight event
 *    when a player says "stop" (`Query.close()` per task, `interrupt()` when
 *    persistent).
 *  - Each finished task appends a deterministic outcome line to the
 *    conversation log, so the next (fresh) session knows how it went.
 *  - Thinking is set explicitly per tier rather than left to SDK defaults.
 *
 * Rate limits (per `SDKRateLimitEvent` with status='rejected', or assistant
 * `error: 'rate_limit'`): whisper warning to the last conversation partner,
 * drop subsequent pushes until cooldown expires. No retry loop — would burn
 * more quota per ARCHITECTURE.md "Resilience".
 */

import { coalesceMessages, expectsReply, isDirectAddress, isSyntheticMessage, silentNudgeText } from "../coalesce.js";
import {
  query,
  startup,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type WarmQuery,
} from "@anthropic-ai/claude-agent-sdk";
import type { Bot } from "mineflayer";
import { recordConversation } from "../../memory/conversation-log.js";
import { setNearDuplicateGuard } from "../../skills/chat.js";
import {
  beginTask,
  clip,
  endTask,
  hasReplied,
  recordEvent,
  takeRoutedChat,
  type RoutedChatMeta,
} from "../../observability/telemetry.js";
import type { TaskOutcome } from "../../observability/telemetry-types.js";
import { getCurrentConversationPartner, nameAliases } from "../../orchestrator/chat-router.js";
import { getBotState } from "../../state/index.js";
import { buildAgentContext } from "../planning-context.js";
import type { SkillSpec } from "../../skills/registry.js";
import type { BotConfig, ModelHint, SessionMode } from "../../types.js";
import { modelIdFor, RateLimitCooldown } from "../behavior.js";
import {
  ALLOWED_TOOL_NAMES,
  MCP_SERVER_NAME,
  allowedToolNamesFor,
  buildSkillsServer,
  buildSkillsServerFor,
  inFlightTool,
  resetFailureGuard,
  setTaskAskers,
  speakTo,
  type ToolGate,
} from "../skill-tools.js";
import { jobLabel } from "../../jobs/describe.js";
import { getJobRunner } from "../../jobs/registry.js";
import { buildSystemPrompt } from "../system-prompt.js";
import { EarlyEndTracker } from "./early-end.js";
import { sdkIsolation } from "./sdk-isolation.js";
import { WarmSlot } from "./warm-slot.js";
import { summarizeInit, type InitLike } from "./init-summary.js";
import { MAX_TURNS_PER_EVENT } from "../limits.js";
import {
  MID_ACTION_MIN_TOOL_MS,
  buildMidActionServer,
  asksForInfo,
  doAfterSpec,
  midActionMessage,
  midActionNote,
  midActionSpecs,
  midActionSystemPrompt,
  resolveMidAction,
  soundsUrgent,
  type MidActionDecision,
  type Waited,
} from "../mid-action.js";
import { beginQuickAckTask, endQuickAckTask } from "../quick-ack.js";
import type {
  AgentBackend,
  LastTurnError,
  RateLimitInfo,
  SessionUsage,
  TurnUsage,
  WindowStats,
} from "./types.js";

// Thinking depth for Haiku 5.5. It only accepts adaptive thinking (a fixed
// `budgetTokens` is a 400), so effort is the lever. `medium` is the API
// default, set explicitly so it's visible and tunable: enough to sequence
// gather → craft → place and compute placeBlocks coordinates; drop to `low`
// if first-reply latency in botReport.sh runs high.
const HAIKU_EFFORT = "medium" as const;
// Upper bound on building the per-message world context. If the bot is mid-
// reconnect or the block scan stalls, send the chat without context rather
// than holding the queue.
const CONTEXT_TIMEOUT_MS = 2_000;
// per_task: after a forced close (player stop), the abandoned tool call may
// still be running in-process. Wait this long for it to wind down before the
// next task's skills start driving the bot, so two skills never fight. Sized
// to outlast the slowest step that doesn't poll the stop flag (a 30s dig);
// the stop flag is re-asserted while waiting so the next task's
// `cancellation.begin()` can't race it.
const TOOL_IDLE_WAIT_MS = 35_000;
const TOOL_IDLE_POLL_MS = 200;
const MAX_LABEL_CHARS = 120;
// per_task: pause after a task (or connecting) before warming the next session, so the spawn doesn't land on top of it.
const WARM_DELAY_MS = 250;
const WARM_INIT_TIMEOUT_MS = 15_000;
// Mid-action session (see runMidAction): hard cap before the message falls back to the normal queue.
const MID_ACTION_TIMEOUT_MS = 15_000;
/** How often requests on hold are checked against the running job. */
const HOLD_POLL_MS = 500;
/** Tools that change nothing in the world: a task that used only these has not carried anything out. */
const TALK_OR_LOOK: ReadonlySet<string> = new Set(["say", "whisper", "inspect", "observeSurroundings", "checkInventory", "planRoute", "doAfter"]);
/** How often waiting messages are checked against the tool in flight while a task runs. */
const MID_ACTION_POLL_MS = 250;
// When per-event turn count crosses this fraction of the cap, the loop emits
// a one-shot warn line so we notice approaching termination before the SDK
// kills the turn silently.
const TURN_WARN_FRACTION = 0.8;
const DEFAULT_COOLDOWN_SECONDS = 5 * 60;
// Pro plan's rolling 5h window. We never assume the bot starts the window at
// 0% — other Claude usage on this account counts too. We only show absolute
// utilization when the SDK reports it via rate_limit_event (which only fires
// at ~80%+ thresholds). Between events, we display the bot's contribution
// and, once we have ≥2 anchors, an extrapolated estimate of current util.
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
// Need a non-trivial utilization delta between two anchors before we trust
// the derived budget — small deltas amplify noise. ~1 percentage point.
const MIN_UTILIZATION_DELTA_FOR_BUDGET = 0.01;

/**
 * One bot-billable sample (input + output tokens per the user's chosen
 * weighting — cache reads excluded). Buffered in a rolling 5h window so we
 * can answer "how much has this bot contributed since the SDK's most recent
 * rate-limit signal".
 */
interface WindowSample {
  at: number;
  billable: number;
}

/**
 * Snapshot of (a) what the SDK told us about Pro-window utilization and
 * (b) the bot's billable-token cumulative count at the same moment. Two
 * anchors let us derive a token-per-utilization budget by linear fit.
 */
interface CalibrationAnchor {
  at: number;
  utilization: number;
  botBillableInWindow: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Async queue feeding the SDK's streaming-input prompt.
// Single-producer / single-consumer (the SDK iterates).
// ─────────────────────────────────────────────────────────────────────────────

class UserMessageQueue implements AsyncIterable<SDKUserMessage> {
  private pending: SDKUserMessage[] = [];
  private resolver: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(msg: SDKUserMessage): void {
    if (this.closed) return;
    if (this.resolver) {
      const r = this.resolver;
      this.resolver = null;
      r({ value: msg, done: false });
      return;
    }
    this.pending.push(msg);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.resolver) {
      const r = this.resolver;
      this.resolver = null;
      r({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        const next = this.pending.shift();
        if (next !== undefined) {
          return Promise.resolve({ value: next, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => {
          this.resolver = resolve;
        });
      },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ClaudeBackend — owns one bot's SDK session
// ─────────────────────────────────────────────────────────────────────────────

export interface ClaudeBackendOptions {
  bot: Bot;
  botConfig: BotConfig;
  /**
   * Overrides for composed use (the hybrid planner). When omitted, the backend
   * reproduces the standalone Claude bot exactly: full system prompt, all 36
   * tools, and the bot's configured model tier.
   */
  systemPrompt?: string;
  specs?: SkillSpec[];
  modelHint?: ModelHint;
  /**
   * Prepend a fresh world-context block to every task message. Defaults to
   * true for the standalone bot and false when `systemPrompt` is overridden
   * (the hybrid planner injects its own context).
   */
  injectWorldContext?: boolean;
  /**
   * Session scoping. Defaults to `botConfig.session_mode` for the standalone
   * bot and to `persistent` when `systemPrompt` is overridden (hybrid planner).
   */
  sessionMode?: SessionMode;
}

/** When a queued message arrived, which chat routed it, and what a mid-action session made of it. */
interface PendingMeta {
  at: number;
  chat: RoutedChatMeta | null;
  /**
   * It was looked at while something else ran (once is enough), by a mid-action session or by a task calling doAfter:
   * what was decided, if anything, and what the player was told. "later" also waits for a running job, see `onHold`.
   */
  seen?: Waited;
  /** Where the player stood when they said it: after a walk they can be too far away to see. */
  where?: string;
}

/** Telemetry-only: one queued/running event, FIFO-aligned with `eventLabels`. */
interface TelemetryTask {
  request: string;
  metas: PendingMeta[];
  coalesced: number;
  contextBuildMs: number | null;
  contextChars: number | null;
  contextInjected: boolean;
  taskId: string | null;
  startedAt: number;
  rateLimited: boolean;
}

/** How an event ended, for its task_end telemetry. */
interface TaskEndInfo {
  outcome: TaskOutcome;
  subtype: string;
  numTurns: number | null;
  usage: TurnUsage | null;
}

/** A pre-warmed process and the gate its tools were built with. */
interface WarmSession {
  warm: WarmQuery;
  gate: ToolGate;
  close(): void;
}

/** One SDK `query()` plus the input queue feeding it. */
interface ActiveSession {
  query: Query;
  /** Closed with the session, so a dying process can't act any more. */
  gate: ToolGate;
  input: UserMessageQueue;
  /** A `result` arrived for this session's (per_task) message. */
  resulted: boolean;
  /** We closed it on purpose (task done, player stop, or shutdown). */
  closedByUs: boolean;
  /** Closed because a player said stop, or for a message that couldn't wait (`superseded`). */
  interrupted: boolean;
  superseded?: boolean;
  /** The task answers a direct address (name mention, whisper, @all, an answer to our question) or a job event: silence is a bug. */
  direct?: boolean;
  /** The player messages this task answers (formatted), for the silent-turn nudge. */
  batch?: string[];
  /** The same as they arrived (no notes added), and where they came from. */
  raw?: Array<{ content: string; meta: PendingMeta }>;
  /** per_task: watches the stream for a terminal say so the useless final text-only call can be skipped. */
  early?: EarlyEndTracker;
  /** We interrupted the query because its last turn was a terminal say (the `result` that follows is a normal finish). */
  earlyEnd?: boolean;
  /** per_task: started from the pre-warmed process (see warm-slot.ts). */
  warm?: boolean;
  /** The model has started answering, so the message can't be safely replayed. */
  responded?: boolean;
  /** The message this session was given, to replay if a warm process turns out to be dead. */
  message?: SDKUserMessage;
}

export class ClaudeBackend implements AgentBackend {
  private readonly cooldown = new RateLimitCooldown();
  private readonly mode: SessionMode;
  /** persistent mode: the one long-lived session. */
  private persistent: ActiveSession | null = null;
  /** per_task mode: the running task's session, if any. */
  private task: ActiveSession | null = null;
  private taskStarting = false;
  /** A stop arrived while the next task was being prepared: don't open it. */
  private startAborted = false;
  /** per_task mode: messages waiting for the next task. */
  private pending: string[] = [];
  /** Index-aligned with `pending`. */
  private pendingMeta: PendingMeta[] = [];
  /** Telemetry-only, index-aligned with `eventLabels`. */
  private telemetryTasks: TelemetryTask[] = [];
  /**
   * The SDK emits one assistant message per content block (thinking, text,
   * each tool_use) sharing the API message id; count a turn once per id so a
   * thinking-only block doesn't inflate the count.
   */
  private lastAssistantMessageId: string | null = null;
  /** Labels of in-flight events, FIFO, for outcome lines in the conversation log. */
  private eventLabels: string[] = [];
  private stopped = false;
  /** per_task standalone bot: the pre-warmed session for the next task. Disable with BOT_NO_WARM=1. */
  private readonly warm: WarmSlot<WarmSession> | null;
  private warmTimer: NodeJS.Timeout | undefined;
  /** The running mid-action session (at most one). No task starts while it decides about a queued message. */
  private midAction: { abort: () => void } | null = null;
  private midActionTimer: NodeJS.Timeout | undefined;
  private holdTimer: NodeJS.Timeout | undefined;
  /** This event called a tool that does something, not only talk / look. */
  private actedThisEvent = false;
  /** This event put its request on hold (doAfter). */
  private postponedThisEvent = false;

  private sessionUsage: SessionUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    total_cost_usd: 0,
    turns: 0,
  };
  private lastTurnUsage: TurnUsage | null = null;
  private latestRateLimitInfo: RateLimitInfo | null = null;
  private lastTurnError: LastTurnError | null = null;
  private turnsThisEvent = 0;
  private warnedThisEvent = false;
  // Haiku 5.5 runs safety classifiers with no server-side fallback; a refused
  // task would otherwise end silently.
  private refusedThisEvent = false;
  // Messages handed to the SDK whose `result` hasn't arrived yet.
  private eventsInFlight = 0;
  private interruptRequested = false;
  // True while the max-turns status follow-up is queued, so it can't recurse.
  private followUpQueued = false;
  // Serializes async context-building so messages keep their arrival order.
  private pushChain: Promise<void> = Promise.resolve();
  private windowSamples: WindowSample[] = [];
  private anchors: CalibrationAnchor[] = [];
  // Resolver for the in-flight `runTurn` (hybrid coordinator use). The
  // coordinator drives one turn at a time and awaits it, so at most one is
  // outstanding. Resolved when the event's `result` arrives, or on cooldown.
  private pendingTurn: (() => void) | null = null;

  constructor(private readonly opts: ClaudeBackendOptions) {
    this.mode =
      opts.sessionMode ??
      (opts.systemPrompt !== undefined ? "persistent" : opts.botConfig.session_mode);
    console.log(`[${opts.bot.username}] claude backend session mode: ${this.mode}`);
    this.warm =
      this.mode === "per_task" && opts.systemPrompt === undefined && process.env.BOT_NO_WARM !== "1"
        ? new WarmSlot(async () => {
            const gate: ToolGate = { open: true };
            const warm = await startup({ options: this.sessionOptions(gate), initializeTimeoutMs: WARM_INIT_TIMEOUT_MS });
            return { warm, gate, close: () => warm.close() };
          }, {
            onError: (err) =>
              console.warn(`[${opts.bot.username}] session warm-up failed (next task starts cold):`, err instanceof Error ? err.message : err),
          })
        : null;
    if (this.mode === "persistent") this.persistent = this.openSession();
    else this.warmSoon();
  }

  /** Warm the next session once the bot is idle. */
  private warmSoon(): void {
    if (!this.warm || this.stopped) return;
    clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(() => {
      // Busy again: onSessionEnded calls back here when that task is over.
      if (!this.stopped && !this.isBusy()) this.warm?.prepare();
    }, WARM_DELAY_MS);
    this.warmTimer.unref?.();
  }

  /** Standalone per-task bot only (the hybrid planner overrides the system prompt and runs persistent). */
  private earlyEndEnabled(): boolean {
    return this.mode === "per_task" && this.opts.systemPrompt === undefined && process.env.BOT_NO_EARLY_END !== "1";
  }

  /**
   * Options for one SDK session, cold or pre-warmed. The MCP server is rebuilt per session — an MCP
   * server instance binds to one transport, and it's cheap (in-process).
   */
  private sessionOptions(gate: ToolGate): Options {
    const { bot, botConfig, systemPrompt, specs, modelHint } = this.opts;
    const skillsServer = specs ? buildSkillsServerFor(bot, specs, gate) : buildSkillsServer(bot, gate, [this.doAfterTool()]);
    const allowedTools = specs ? allowedToolNamesFor(specs) : [...ALLOWED_TOOL_NAMES, `mcp__${MCP_SERVER_NAME}__doAfter`];
    const hint = modelHint ?? botConfig.model_hint;
    return {
      model: modelIdFor(hint),
      // Haiku 5.5: adaptive thinking steered by effort. No fallbackModel on
      // purpose — the bot runs on Haiku only, so a safety refusal is reported
      // to the player (see the "assistant" case) rather than retried elsewhere.
      ...(hint === "haiku" ? { thinking: { type: "adaptive" as const }, effort: HAIKU_EFFORT } : {}),
      systemPrompt: systemPrompt ?? buildSystemPrompt(bot.username),
      mcpServers: { [MCP_SERVER_NAME]: skillsServer },
      // Only OUR skill server: without this the session also loads the account's claude.ai connectors
      // (seen: Haiku calling a Docs `batch` tool, and ~5k extra cached tokens of foreign tool definitions).
      strictMcpConfig: true,
      // SDK isolation (see sdk-isolation.ts): no operator settings / plugins / skills / CLAUDE.md / auto-memory.
      ...sdkIsolation(),
      // Disable Claude Code's built-in tools — the NPC's surface is the skill layer only.
      tools: [],
      allowedTools,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      persistSession: false,
      maxTurns: MAX_TURNS_PER_EVENT,
      // Raw stream events give the exact end of each API turn, which the early-end tracker needs.
      ...(this.earlyEndEnabled() ? { includePartialMessages: true } : {}),
    };
  }

  /** Start one SDK session, on the pre-warmed process when there is one. */
  private openSession(warm: WarmSession | null = null): ActiveSession {
    const input = new UserMessageQueue();
    let gate: ToolGate = { open: true };
    let q: Query | null = null;
    if (warm) {
      try {
        q = warm.warm.query(input);
        gate = warm.gate;
      } catch (err) {
        console.warn(`[${this.opts.bot.username}] warm session unusable, starting cold:`, err instanceof Error ? err.message : err);
      }
    }
    const isWarm = q !== null;
    q ??= query({ prompt: input, options: this.sessionOptions(gate) });

    const active: ActiveSession = {
      query: q,
      gate,
      input,
      resulted: false,
      closedByUs: false,
      interrupted: false,
      ...(isWarm ? { warm: true } : {}),
      ...(this.earlyEndEnabled() ? { early: new EarlyEndTracker() } : {}),
    };
    void this.runSession(active);
    return active;
  }

  private async runSession(active: ActiveSession): Promise<void> {
    const { bot } = this.opts;
    try {
      for await (const msg of active.query) {
        if (!active.gate.open) continue; // closed: the next task may be running, these are no longer ours to book
        try {
          this.handleMessage(msg, active);
        } catch (err) {
          console.warn(`[${bot.username}] message-handler error:`, err);
        }
      }
    } catch (err) {
      if (!this.stopped && !active.closedByUs) {
        console.error(`[${bot.username}] agent loop crashed:`, err);
      }
    } finally {
      this.onSessionEnded(active);
    }
  }

  /**
   * A session's message stream ended. per_task: if it ended without a result
   * (player stop or crash), close out the task's bookkeeping here; then start
   * the next queued task. persistent: the bot's only session is gone.
   */
  private onSessionEnded(active: ActiveSession): void {
    if (this.mode === "persistent") {
      // Never leave the hybrid coordinator awaiting a turn on a dead session.
      this.resolvePendingTurn();
      return;
    }
    if (this.task !== active) return;
    if (active.warm && !active.responded && !active.resulted && !active.closedByUs && !this.stopped && active.message) {
      // The idle process died before the model saw the message: nothing has run yet, so replay it on a cold session.
      console.warn(`[${this.opts.bot.username}] warm session ended before answering; retrying on a fresh one`);
      try {
        const retry = this.openSession();
        retry.direct = active.direct;
        retry.batch = active.batch;
        retry.raw = active.raw;
        retry.message = active.message;
        this.task = retry;
        retry.input.push(active.message);
        return;
      } catch (err) {
        console.error(`[${this.opts.bot.username}] retry failed:`, err);
      }
    }
    this.task = null;
    if (!active.resulted && !this.stopped && active.earlyEnd && !active.interrupted) {
      // Early end whose `result` never arrived (the interrupt fell back to close): still a normal finish.
      console.log(`[${this.opts.bot.username}] event complete after ${this.turnsThisEvent} turn(s) — ended after say (no result message)`);
      this.finishEvent("finished", { outcome: "finished", subtype: "ended_after_say", numTurns: null, usage: null });
    } else if (!active.resulted && !this.stopped) {
      const status = active.superseded ? "dropped halfway for a newer message" : active.interrupted ? "stopped by player" : "ended unexpectedly";
      if (!active.interrupted) {
        this.lastTurnError = { subtype: "session_ended_without_result", at: Date.now() };
      }
      console.log(
        `[${this.opts.bot.username}] task ${status} after ${this.turnsThisEvent} turn(s)`,
      );
      this.finishEvent(status, {
        outcome: active.interrupted ? "stopped" : "failed",
        subtype: active.superseded ? "superseded_mid_action" : active.interrupted ? "closed_by_player_stop" : "session_ended_without_result",
        numTurns: null,
        usage: null,
      });
    }
    void this.maybeStartTask();
    if (!this.isBusy()) this.warmSoon();
  }

  /**
   * per_task: close a task's session and move on at once. The SDK's stream only ends when its process has exited
   * (~2 s after close), which the next task needn't wait for; the late onSessionEnded from the stream is a no-op.
   */
  private closeTask(active: ActiveSession): void {
    active.closedByUs = true;
    active.gate.open = false;
    active.input.close();
    active.query.close();
    this.onSessionEnded(active);
  }

  /** Per-event bookkeeping shared by every way an event can end. */
  private finishEvent(status: string, end: TaskEndInfo): number {
    const turns = this.turnsThisEvent;
    this.turnsThisEvent = 0;
    this.lastAssistantMessageId = null;
    this.warnedThisEvent = false;
    if (this.refusedThisEvent) {
      this.refusedThisEvent = false;
      status = "declined by the model's safety check";
    } else if (status === "finished" && this.postponedThisEvent) {
      status = "NOT done yet, on hold until the running job is over";
    } else if (status === "finished" && !this.actedThisEvent) {
      // "finished" next to a promise ("sure, after the logs") read as "done" to the next task
      status = "only talked, nothing was done";
    }
    this.actedThisEvent = false;
    this.postponedThisEvent = false;
    this.endTelemetryTask(turns, end);
    endQuickAckTask(this.opts.bot.username);
    resetFailureGuard(this.opts.bot.username);
    const label = this.eventLabels.shift();
    if (label) {
      void recordConversation(this.opts.bot.username, {
        kind: "outcome",
        text: `${label} → ${status} (${turns} step${turns === 1 ? "" : "s"})`,
      });
    }
    this.resolvePendingTurn();
    return turns;
  }

  private lastInitSummary = "";
  /** One compact line proving what the SDK session actually loaded (logged on first sight and whenever it changes). */
  private logInit(msg: InitLike, tag: string): void {
    const line = summarizeInit(msg);
    if (line === this.lastInitSummary) return;
    this.lastInitSummary = line;
    console.log(`${tag} sdk init: ${line}`);
  }

  private handleMessage(msg: SDKMessage, active: ActiveSession): void {
    const { bot } = this.opts;
    const tag = `[${bot.username}]`;

    if (msg.type === "stream_event" || msg.type === "assistant") active.responded = true;
    if (active.early && !active.earlyEnd && active.early.feed(msg)) this.endAfterSay(active);

    switch (msg.type) {
      case "system": {
        if (msg.subtype === "init") this.logInit(msg as unknown as InitLike, tag);
        break;
      }
      case "assistant": {
        const messageId = (msg.message as { id?: string } | undefined)?.id ?? null;
        if (messageId === null || messageId !== this.lastAssistantMessageId) {
          this.turnsThisEvent += 1;
        }
        this.lastAssistantMessageId = messageId;
        const turnLabel = `[turn ${this.turnsThisEvent}/${MAX_TURNS_PER_EVENT}]`;
        const content = (msg.message?.content ?? []) as Array<{
          type: string;
          text?: string;
          name?: string;
          input?: unknown;
        }>;
        for (const block of content) {
          if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
            console.log(
              `${tag} ${turnLabel} thinking: ${block.text.slice(0, 240).replace(/\s+/g, " ")}`,
            );
          }
          if (block.type === "tool_use") {
            console.log(`${tag} ${turnLabel} → ${shortToolName(block.name)}(${shortJson(block.input)})`);
            if (!TALK_OR_LOOK.has(shortToolName(block.name))) this.actedThisEvent = true;
          }
        }
        if (
          !this.warnedThisEvent &&
          this.turnsThisEvent >= Math.floor(MAX_TURNS_PER_EVENT * TURN_WARN_FRACTION)
        ) {
          this.warnedThisEvent = true;
          console.warn(
            `${tag} approaching max_turns (${this.turnsThisEvent}/${MAX_TURNS_PER_EVENT}); SDK will terminate this event soon`,
          );
        }
        if (msg.error === "rate_limit") {
          this.recordRateLimit("assistant_error", null);
          this.startCooldown(null);
        }
        const apiMessage = msg.message as
          | { stop_reason?: string | null; stop_details?: { category?: string | null } | null }
          | undefined;
        if (apiMessage?.stop_reason === "refusal" && !this.refusedThisEvent) {
          this.refusedThisEvent = true;
          console.warn(`${tag} ${turnLabel} model declined (refusal, category=${apiMessage.stop_details?.category ?? "none"})`);
          this.notifyRefusal();
        }
        return;
      }

      case "rate_limit_event": {
        const info = (msg.rate_limit_info ?? null) as RateLimitInfo | null;
        this.latestRateLimitInfo = info;
        // Log the full payload so we learn which fields actually populate
        // (per ROADMAP "Pro window precision" — utilization may only appear
        // under allowed_warning / rejected).
        console.log(`${tag} rate-limit event: ${JSON.stringify(info)}`);
        const util = info && typeof info.utilization === "number" ? info.utilization : null;
        if (util !== null) {
          this.recordAnchor(util);
        }
        const rlStatus = typeof info?.status === "string" ? info.status : "unknown";
        if (rlStatus !== "allowed") {
          const resetsAtSec = info && typeof info.resetsAt === "number" ? info.resetsAt : null;
          this.recordRateLimit(rlStatus, resetsAtSec);
        }
        if ((info?.status as string | undefined) === "rejected") {
          const resetsAt = info && typeof info.resetsAt === "number" ? info.resetsAt : null;
          this.startCooldown(resetsAt);
        }
        return;
      }

      case "result": {
        const turnsForEvent = this.turnsThisEvent;
        this.eventsInFlight = Math.max(0, this.eventsInFlight - 1);
        active.resulted = true;
        const wasInterrupted = this.interruptRequested;
        this.interruptRequested = false;
        const wasFollowUp = this.followUpQueued;
        this.followUpQueued = false;
        // v2: Haiku plans in plain text (invisible) and ends the turn without say. One nudge, never a loop.
        const silent = active.direct === true && !wasFollowUp && !wasInterrupted && msg.subtype === "success" && !hasReplied(this.opts.bot.username);
        // Our own interrupt after a terminal say surfaces as error_during_execution; that is a normal finish.
        const endedAfterSay = active.earlyEnd === true && !wasInterrupted && msg.subtype !== "success" && !active.interrupted;
        if (msg.subtype === "success" || endedAfterSay) {
          const usage = msg.usage as Partial<TurnUsage> | undefined;
          const totalCost = (msg as { total_cost_usd?: number | null }).total_cost_usd ?? null;
          const turn: TurnUsage = {
            input_tokens: usage?.input_tokens ?? 0,
            output_tokens: usage?.output_tokens ?? 0,
            cache_creation_input_tokens: usage?.cache_creation_input_tokens ?? 0,
            cache_read_input_tokens: usage?.cache_read_input_tokens ?? 0,
            total_cost_usd: totalCost,
          };
          this.lastTurnUsage = turn;
          this.sessionUsage.input_tokens += turn.input_tokens;
          this.sessionUsage.output_tokens += turn.output_tokens;
          this.sessionUsage.cache_creation_input_tokens += turn.cache_creation_input_tokens;
          this.sessionUsage.cache_read_input_tokens += turn.cache_read_input_tokens;
          if (turn.total_cost_usd !== null && this.sessionUsage.total_cost_usd !== null) {
            this.sessionUsage.total_cost_usd += turn.total_cost_usd;
          }
          this.sessionUsage.turns += 1;
          this.lastTurnError = null;
          const billable = turn.input_tokens + turn.output_tokens;
          this.windowSamples.push({ at: Date.now(), billable });
          this.pruneWindow();
          const costStr = turn.total_cost_usd !== null ? ` $${turn.total_cost_usd.toFixed(4)}` : "";
          console.log(
            `${tag} event complete after ${turnsForEvent} turn(s) — in=${turn.input_tokens} out=${turn.output_tokens} cache_create=${turn.cache_creation_input_tokens} cache_read=${turn.cache_read_input_tokens} billable=${billable}${costStr}`,
          );
        } else if (wasInterrupted) {
          // We asked for this (player said "stop"); not an error worth a red banner.
          console.log(`${tag} event interrupted after ${turnsForEvent} turn(s) (player stop)`);
        } else {
          this.lastTurnError = { subtype: msg.subtype, at: Date.now() };
          console.warn(`${tag} event ended after ${turnsForEvent} turn(s): ${msg.subtype}`);
        }
        this.finishEvent(
          msg.subtype === "success" || endedAfterSay
            ? "finished"
            : wasInterrupted
              ? "stopped by player"
              : msg.subtype === "error_max_turns"
                ? "cut off at the step limit"
                : `failed (${msg.subtype})`,
          {
            outcome:
              msg.subtype === "success" || endedAfterSay
                ? "finished"
                : wasInterrupted
                  ? "stopped"
                  : msg.subtype === "error_max_turns"
                    ? "max_turns"
                    : "failed",
            subtype: endedAfterSay ? "ended_after_say" : msg.subtype,
            numTurns: !endedAfterSay && typeof (msg as { num_turns?: unknown }).num_turns === "number"
              ? (msg as { num_turns: number }).num_turns
              : null,
            usage: usageOf(msg),
          },
        );
        if (msg.subtype === "error_max_turns" && !wasInterrupted && !wasFollowUp) {
          this.queueMaxTurnsFollowUp();
        } else if (silent) {
          this.queueSilentFollowUp(active.batch ?? []);
        }
        if (this.mode === "per_task") {
          // Task done: tear the session down; onSessionEnded starts the next one.
          this.closeTask(active);
        }
        return;
      }

      default:
        return;
    }
  }

  /**
   * The model's last turn was a terminal say (+ background launchers), all tools succeeded: skip the final text-only
   * API call nobody sees. Interrupt (the result still carries usage); if it doesn't wind down in 3 s, close.
   */
  private endAfterSay(active: ActiveSession): void {
    active.earlyEnd = true;
    console.log(`[${this.opts.bot.username}] terminal say — ending the session before the final text-only call`);
    const q = active.query;
    const timer = setTimeout(() => {
      if (!active.resulted && !active.closedByUs) {
        active.closedByUs = true;
        active.input.close();
        q.close();
      }
    }, 3_000);
    timer.unref?.();
    void q.interrupt().catch(() => {
      clearTimeout(timer);
      if (!active.resulted && !active.closedByUs) {
        active.closedByUs = true;
        active.input.close();
        q.close();
      }
    });
  }

  /**
   * After a max-turns cutoff the player would otherwise hear nothing. Queue one
   * short orchestrator note asking the model to report and offer to continue.
   */
  private queueMaxTurnsFollowUp(): void {
    if (this.stopped || this.cooldown.isActive()) return;
    const partner = getCurrentConversationPartner(this.opts.bot.username);
    const how = partner ? `say (or whisper to ${partner} if they whispered you)` : "say";
    this.followUpQueued = true;
    this.pushUserMessage(
      `[orchestrator note — not a player message] You ran out of steps on the last request and were cut off mid-task. Using only ${how}, tell the player in one short line what you got done and what's left, and ask if they want you to keep going. Don't call any other tool this turn.`,
    );
  }

  /** The model ended a directly-addressed task without calling say/whisper: ask once for the reply. */
  private queueSilentFollowUp(unanswered: readonly string[]): void {
    if (this.stopped || this.cooldown.isActive()) return;
    const partner = getCurrentConversationPartner(this.opts.bot.username);
    const how = partner ? `say (or whisper to ${partner} if they whispered you)` : "say";
    console.log(`[${this.opts.bot.username}] task ended without say/whisper; nudging once`);
    this.followUpQueued = true;
    this.pushUserMessage(silentNudgeText(how, unanswered.filter((m) => !m.startsWith("[orchestrator note"))));
  }

  /** True while an event is running (or, per_task, about to start). */
  isBusy(): boolean {
    if (this.mode === "per_task") return this.task !== null || this.taskStarting || this.midAction !== null;
    return this.eventsInFlight > 0;
  }

  /**
   * Abort the in-flight event (player said "stop"). Queued messages —
   * including the stop message itself — are processed next.
   *  - per_task: close the task's session outright (synchronous, can't be
   *    ignored by a model mid-loop); `onSessionEnded` finishes bookkeeping.
   *  - persistent: SDK `interrupt()`; the session survives.
   * Returns false when idle or when the SDK rejects the interrupt.
   */
  async interruptCurrentEvent(): Promise<boolean> {
    if (this.stopped) return false;
    if (this.mode === "per_task") {
      // Stop beats whatever was being decided; that message stays queued and is read together with the stop.
      const deciding = this.midAction;
      deciding?.abort();
      this.releaseHeld();
      const active = this.task;
      if (!active && deciding) return true;
      if (!active) {
        // Mid-start (waiting for the old tool / building context): the batch
        // is already spliced out of `pending`, so without this the stop would
        // only be seen after that whole task ran.
        if (this.taskStarting) {
          this.startAborted = true;
          return true;
        }
        return false;
      }
      active.interrupted = true;
      this.closeTask(active);
      console.log(`[${this.opts.bot.username}] closed in-flight task session (player stop)`);
      return true;
    }
    const session = this.persistent?.query;
    if (!session || this.eventsInFlight === 0) return false;
    this.interruptRequested = true;
    try {
      await session.interrupt();
      console.log(`[${this.opts.bot.username}] interrupted in-flight event`);
      return true;
    } catch (err) {
      this.interruptRequested = false;
      console.warn(`[${this.opts.bot.username}] interrupt failed:`, err);
      return false;
    }
  }

  private resolvePendingTurn(): void {
    if (this.pendingTurn) {
      const resolve = this.pendingTurn;
      this.pendingTurn = null;
      resolve();
    }
  }

  /**
   * Push one message and resolve when its event completes (a `result` message,
   * or a rate-limit cooldown). For the hybrid coordinator, which needs to await
   * a planning turn before inspecting the task queue. Not part of `AgentBackend`
   * — standalone use stays fire-and-forget via `pushUserMessage`.
   */
  runTurn(content: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.pendingTurn = resolve;
      this.pushUserMessage(content);
    });
  }

  private pruneWindow(): void {
    const cutoff = Date.now() - FIVE_HOURS_MS;
    while (this.windowSamples.length > 0 && this.windowSamples[0]!.at < cutoff) {
      this.windowSamples.shift();
    }
  }

  private sumWindow(): number {
    let total = 0;
    for (const s of this.windowSamples) total += s.billable;
    return total;
  }

  /**
   * Capture an SDK-reported utilization sample. Pairs with the bot's current
   * 5h-rolling billable count so two anchors can derive a tokens-per-util
   * budget. We retain the most recent few anchors; only the two latest feed
   * the budget calc, but keeping a small tail makes future debugging easier.
   */
  private recordAnchor(utilization: number): void {
    this.pruneWindow();
    this.anchors.push({
      at: Date.now(),
      utilization,
      botBillableInWindow: this.sumWindow(),
    });
    while (this.anchors.length > 5) this.anchors.shift();
  }

  /** Tell the conversation partner the request was declined, so the bot doesn't just go quiet. */
  private notifyRefusal(): void {
    const partner = getCurrentConversationPartner(this.opts.bot.username);
    if (!partner) return;
    try {
      this.opts.bot.whisper(partner, "sorry, I can't help with that one — try asking another way?");
    } catch (err) {
      console.warn(`[${this.opts.bot.username}] refusal whisper failed:`, err);
    }
  }

  private startCooldown(resetsAtUnixSeconds: number | null): void {
    const resetsAt =
      resetsAtUnixSeconds ?? Math.ceil(Date.now() / 1000) + DEFAULT_COOLDOWN_SECONDS;
    this.cooldown.start(resetsAt);
    const mins = this.cooldown.remainingMinutes();
    const partner = getCurrentConversationPartner(this.opts.bot.username);
    console.warn(
      `[${this.opts.bot.username}] rate-limited; cooldown ~${mins} min; notifying ${partner ?? "(no recent partner)"}`,
    );
    if (partner) {
      try {
        this.opts.bot.whisper(partner, `gotta take a break, I'm rate-limited — try me again in ~${mins} min`);
      } catch (err) {
        console.warn(`[${this.opts.bot.username}] rate-limit whisper failed:`, err);
      }
    }
    // Don't leave the hybrid coordinator awaiting a turn that won't complete.
    this.resolvePendingTurn();
  }

  pushUserMessage(content: string): void {
    if (this.stopped) return;
    if (this.mode === "per_task") {
      this.pending.push(content);
      const chat = takeRoutedChat(this.opts.bot.username);
      this.pendingMeta.push({ at: Date.now(), chat, where: this.whereIs(chat?.player) });
      void this.maybeStartTask();
      this.watchMidAction();
      return;
    }
    const meta: PendingMeta = { at: Date.now(), chat: takeRoutedChat(this.opts.bot.username) };
    this.pushChain = this.pushChain.then(async () => {
      const ctxStart = Date.now();
      const injected = this.injectsContext();
      const context = injected ? await this.worldContext() : null;
      const ctxMs = context !== null ? Date.now() - ctxStart : null;
      const session = this.persistent;
      if (this.stopped || !session) return;
      this.eventsInFlight += 1;
      this.eventLabels.push(labelFor([content]));
      this.queueTelemetryTask([content], [meta], ctxMs, context, injected);
      session.input.push(userMessage(context ? `${context}\n\n${content}` : content));
    });
  }

  // ── Mid-action messages (mid-action.ts) ──────────────────────────────────

  private midActionEnabled(): boolean {
    return this.mode === "per_task" && this.opts.systemPrompt === undefined && process.env.BOT_NO_MID_ACTION !== "1";
  }

  /** Queued player messages no mid-action session has looked at yet. */
  private unseenChat(): Array<{ content: string; meta: PendingMeta }> {
    return this.pending
      .map((content, i) => ({ content, meta: this.pendingMeta[i]! }))
      .filter(({ content, meta }) => meta !== undefined && !meta.seen && !isSyntheticMessage(content) && !content.startsWith("[orchestrator note"));
  }

  /**
   * A message is waiting behind the running task. In per_task mode it would wait for the whole task (a 40 s walk)
   * before anyone looks at it; instead, once the task is inside a tool call that takes a while, `runMidAction` does.
   * Polled, because the next long call may only start after the message arrived.
   */
  private watchMidAction(): void {
    if (this.midActionTimer || !this.midActionEnabled() || !this.isBusy()) return;
    this.midActionTimer = setInterval(() => {
      const waiting = this.stopped ? [] : this.unseenChat();
      if (waiting.length === 0 || !this.isBusy()) {
        clearInterval(this.midActionTimer);
        this.midActionTimer = undefined;
        return;
      }
      const task = this.task;
      if (this.midAction || !task || task.resulted || task.closedByUs || task.earlyEnd || this.cooldown.isActive()) return;
      const tool = inFlightTool(this.opts.bot.username);
      if (!tool || Date.now() - tool.since < MID_ACTION_MIN_TOOL_MS) return;
      void this.runMidAction(task, tool, waiting);
    }, MID_ACTION_POLL_MS);
    this.midActionTimer.unref?.();
  }

  /**
   * One short session that decides about `waiting` while the task's tool keeps running. It has no action tools; the
   * messages stay in `pending` throughout, and only an answered / ignored one is taken out. While it runs,
   * `maybeStartTask` holds off, so a task that ends meanwhile can't pick the same message up and answer it twice.
   * Not a task: no task_start / task_end, and what it says doesn't count as the task's reply.
   */
  private async runMidAction(
    task: ActiveSession,
    tool: NonNullable<ReturnType<typeof inFlightTool>>,
    waiting: Array<{ content: string; meta: PendingMeta }>,
  ): Promise<void> {
    const { bot, botConfig } = this.opts;
    const tag = `[${bot.username}]`;
    const t0 = Date.now();
    const running = this.eventLabels[0] ?? "something";
    const input = new UserMessageQueue();
    let q: Query | null = null;
    let aborted = false;
    let completed = false;
    let decision: MidActionDecision | null = null;
    let firstSaidAt: number | null = null;
    const said: string[] = [];
    // set when the running action is for somebody else than whoever is talking now
    const askers = playersOf(waiting.map((w) => w.meta));
    const owners = playersOf((task.raw ?? []).map((r) => r.meta));
    const owner = owners.length > 0 && askers.length > 0 && !askers.some((a) => owners.includes(a)) ? owners[owners.length - 1]! : null;
    // Ends the wait below at once: the SDK's own stream only ends ~2 s after close, when the process has exited.
    let endNow!: () => void;
    const ended = new Promise<null>((resolve) => {
      endNow = () => resolve(null);
    });
    const abort = (): void => {
      aborted = true;
      endNow();
      q?.close();
    };
    this.midAction = { abort };
    // Whatever is decided, a task follows soon: have its session ready.
    this.warm?.prepare();
    const timer = setTimeout(endNow, MID_ACTION_TIMEOUT_MS);
    const last = waiting[waiting.length - 1]!;
    const whisperTo = /^\[whisper from ([^\]]+)\]/.exec(last.content)?.[1];
    const early = new EarlyEndTracker();
    try {
      const specs: SkillSpec[] = midActionSpecs({
        objection: () =>
          owner && !waiting.some((w) => soundsUrgent(w.content))
            ? `not stopped: ${owner} asked for what you're doing and is waiting for it, and this is someone else. Call doAfter (you do it right after), or switchNow again only if they're in danger.`
            : null,
        reply: async (text) => {
          const speak = specs.find((s) => s.name === (whisperTo ? "whisper" : "say"))!;
          const r = await speak.run(bot, whisperTo ? { player: whisperTo, message: text } : { message: text });
          if (!r.ok) console.warn(`${tag} [mid-action] reply not sent: ${r.message}`);
        },
        onSaid: (text) => {
          firstSaidAt ??= Date.now();
          said.push(text);
        },
        onDecision: (d) => {
          if (aborted) return;
          // "now", but the task ended by itself meanwhile: nothing was dropped, it is simply next
          decision = d === "now" && !this.supersede(task) ? "later" : d;
          console.log(`${tag} [mid-action] ${decision === "now" ? `dropping ${tool.name} for this message` : "queued for after the current action"}`);
        },
        onDone: () => {
          completed = true;
          endNow();
        },
      });
      const { server, allowedTools } = buildMidActionServer(bot, specs);
      const context = await this.worldContext();
      if (aborted || this.stopped) return;
      const hint = botConfig.model_hint;
      q = query({
        prompt: input,
        options: {
          model: modelIdFor(hint),
          ...(hint === "haiku" ? { thinking: { type: "adaptive" as const }, effort: "low" as const } : {}),
          systemPrompt: midActionSystemPrompt(bot.username),
          mcpServers: { [MCP_SERVER_NAME]: server },
          strictMcpConfig: true,
          ...sdkIsolation(),
          tools: [],
          allowedTools,
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          persistSession: false,
          maxTurns: 4,
          includePartialMessages: true,
        },
      });
      console.log(`${tag} [mid-action] looking at ${waiting.length} message(s) while ${tool.name} runs`);
      input.push(
        userMessage(
          midActionMessage({
            context,
            tool,
            request: running,
            owner,
            waiting: this.pending.filter((_, i) => this.pendingMeta[i]?.seen !== undefined),
            messages: waiting.map((w) => w.content),
          }),
        ),
      );
      const stream = q[Symbol.asyncIterator]();
      for (;;) {
        const next = stream.next();
        next.catch(() => { /* reported below if we are still waiting for it */ });
        const got = await Promise.race([next, ended]);
        if (got === null || got.done) break;
        const msg = got.value;
        // A real answer has been said: skip the final text-only call.
        if (early.feed(msg)) {
          completed = true;
          break;
        }
        if (msg.type === "assistant") {
          for (const block of (msg.message?.content ?? []) as Array<{ type: string; name?: string; input?: unknown }>) {
            if (block.type === "tool_use") console.log(`${tag} [mid-action] → ${shortToolName(block.name)}(${shortJson(block.input)})`);
          }
        } else if (msg.type === "result") {
          completed = msg.subtype === "success";
          this.addSideUsage(usageOf(msg));
          break;
        }
      }
    } catch (err) {
      if (!this.stopped && !aborted && !completed) console.warn(`${tag} [mid-action] failed:`, err instanceof Error ? err.message : err);
    } finally {
      clearTimeout(timer);
      input.close();
      try { (q as Query | null)?.close(); } catch { /* already closed */ }
      if (!aborted && !this.stopped) {
        // Not named and not answering our question: leaving it alone is a valid choice, busy hands and all.
        const soft = waiting.every((w) => !isDirectAddress(w.content) && w.meta.chat?.route !== "continuation");
        const names = [bot.username, ...nameAliases(bot.username)];
        const outcome = resolveMidAction({ decision, said, completed, soft, question: waiting.every((w) => asksForInfo(w.content, names)) });
        for (const w of waiting) {
          w.meta.seen = { decision: outcome === "later" || outcome === "now" ? outcome : null, running, said, ...(outcome === "now" && owner ? { droppedFor: owner } : {}) };
          if (outcome === "answered" || outcome === "ignored") this.dropPending(w.meta);
        }
        const arrived = Math.min(...waiting.map((w) => w.meta.chat?.at ?? w.meta.at));
        console.log(`${tag} [mid-action] ${outcome} in ${Date.now() - t0}ms`);
        recordEvent(bot.username, {
          kind: "mid_action",
          outcome,
          tool: tool.name,
          replyMs: firstSaidAt !== null ? firstSaidAt - arrived : null,
          durationMs: Date.now() - t0,
        });
      }
      this.midAction = null;
      // The task may have ended while we were deciding; it left the queue to us.
      void this.maybeStartTask();
      this.watchMidAction();
      if (!this.isBusy()) this.warmSoon();
    }
  }

  /** Close the running task for a message that can't wait. The next task start waits for its tool to wind down. */
  private supersede(task: ActiveSession): boolean {
    if (this.task !== task || task.resulted || task.closedByUs) return false; // it ended by itself
    task.interrupted = true;
    task.superseded = true;
    // Stop the body right away. Not while a job runs: then the flag belongs to the job, which nobody asked to drop.
    const state = getBotState(this.opts.bot.username);
    if (state?.currentTool.current() && !getJobRunner(this.opts.bot.username)?.isRunning()) state.cancellation.request();
    this.closeTask(task);
    return true;
  }

  // ── Requests on hold until a job is over ─────────────────────────────────

  /**
   * "Later" means after the running JOB too: a launcher such as achieve returns at once, so the action a message
   * waited for can be over while the work it started is not, and starting the next request would cancel it.
   */
  private onHold(meta: PendingMeta | undefined): boolean {
    if (meta?.seen?.decision !== "later" || meta.seen.stopped) return false;
    const runner = getJobRunner(this.opts.bot.username);
    if (!runner?.hasRequestedJob()) return false;
    return !(runner.isRunning() && runner.current()?.kind === "follow"); // a follow has no end to wait for
  }

  /** A job can also end without a message (cancelled, replaced), so look now and then while something is on hold. */
  private watchHeld(): void {
    if (this.holdTimer || this.stopped || !this.pendingMeta.some((m) => this.onHold(m))) return;
    this.holdTimer = setInterval(() => {
      if (!this.stopped && this.pendingMeta.some((m) => this.onHold(m))) return;
      clearInterval(this.holdTimer);
      this.holdTimer = undefined;
      void this.maybeStartTask();
    }, HOLD_POLL_MS);
    this.holdTimer.unref?.();
  }

  private whereIs(player: string | undefined): string | undefined {
    const p = player ? this.opts.bot.players[player]?.entity?.position : undefined;
    return p ? `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}` : undefined;
  }

  /** A player said stop: what is on hold is not to be done, but the model should know about it when it answers. */
  releaseHeld(): void {
    for (const m of this.pendingMeta) if (m.seen?.decision === "later") m.seen.stopped = true;
  }

  /** The doAfter tool of an ordinary task (mid-action.ts has the one for a blocked task). */
  private doAfterTool(): SkillSpec {
    return doAfterSpec(async ({ request, reply }) => {
      const { bot } = this.opts;
      const runner = getJobRunner(bot.username);
      const job = runner?.isRunning() ? runner.current() : null;
      if (!job || job.chore || job.kind === "follow") {
        return { ok: false, message: job?.kind === "follow" ? "following has no end to wait for: do it now" : "no job is running, so there is nothing to wait for: do it now" };
      }
      const asked = (this.task?.raw ?? []).filter((r) => !isSyntheticMessage(r.content) && !r.content.startsWith("[orchestrator note"));
      const from = asked[asked.length - 1];
      if (this.mode !== "per_task" || !from) {
        return { ok: true, message: `remember to do it when "${jobLabel(job)}" is over. Tell them so with say.` };
      }
      const whisperTo = from.meta.chat?.route === "whisper" ? from.meta.chat.player : null;
      const sent = await speakTo(bot, reply, whisperTo);
      this.postponedThisEvent = true;
      this.pending.push(asked.map((r) => r.content).join("\n"));
      this.pendingMeta.push({ ...from.meta, seen: { decision: "later", running: jobLabel(job), said: sent ? [sent] : [], todo: request } });
      this.watchHeld();
      console.log(`[${bot.username}] on hold until the job is over: ${request}`);
      return { ok: true, message: "It's on hold; you get it back when the job is over. They have your reply. End your turn." };
    });
  }

  private dropPending(meta: PendingMeta): void {
    const i = this.pendingMeta.indexOf(meta);
    if (i < 0) return;
    this.pending.splice(i, 1);
    this.pendingMeta.splice(i, 1);
  }

  /** Tokens spent outside a task still count toward the session's usage. */
  private addSideUsage(u: TurnUsage | null): void {
    if (!u) return;
    this.sessionUsage.input_tokens += u.input_tokens;
    this.sessionUsage.output_tokens += u.output_tokens;
    this.sessionUsage.cache_creation_input_tokens += u.cache_creation_input_tokens;
    this.sessionUsage.cache_read_input_tokens += u.cache_read_input_tokens;
    if (u.total_cost_usd !== null && this.sessionUsage.total_cost_usd !== null) this.sessionUsage.total_cost_usd += u.total_cost_usd;
  }

  private injectsContext(): boolean {
    return this.opts.injectWorldContext ?? this.opts.systemPrompt === undefined;
  }

  /**
   * per_task: if idle and messages are waiting, start a fresh session for all
   * of them (coalesced into one task). Context is built at start time, so it
   * reflects whatever the previous task left behind on disk.
   */
  private async maybeStartTask(): Promise<void> {
    if (this.mode !== "per_task" || this.stopped) return;
    if (this.task || this.taskStarting || this.midAction || this.pending.length === 0) return;
    if (this.pendingMeta.every((m) => this.onHold(m))) {
      this.watchHeld();
      return;
    }
    if (this.cooldown.isActive()) {
      console.log(
        `[${this.opts.bot.username}] cooldown active; dropping ${this.pending.length} queued message(s)`,
      );
      this.pending = [];
      this.pendingMeta = [];
      return;
    }
    this.taskStarting = true;
    this.startAborted = false;
    let aborted = false;
    let warm: WarmSession | null = null;
    try {
      await this.waitForToolIdle();
      const raw = this.pending.map((content, i) => ({ content, meta: this.pendingMeta[i]! }));
      const held = raw.filter((r) => this.onHold(r.meta));
      const taken = raw.filter((r) => !held.includes(r));
      this.pending = held.map((r) => r.content);
      this.pendingMeta = held.map((r) => r.meta);
      if (taken.length === 0) return;
      const metas = taken.map((r) => r.meta);
      const batch = taken.map((r) => (r.meta.seen?.decision ? `${r.content}\n${midActionNote(r.meta.seen, r.meta.where && `${r.meta.chat?.player} was at ${r.meta.where}`)}` : r.content));
      const ctxStart = Date.now();
      const injected = this.injectsContext();
      const context = injected ? await this.worldContext() : null;
      const ctxMs = context !== null ? Date.now() - ctxStart : null;
      warm = (await this.warm?.take()) ?? null;
      if (this.stopped) return;
      if (this.startAborted) {
        console.log(
          `[${this.opts.bot.username}] stop arrived while starting a task; dropping ${batch.length} superseded message(s)`,
        );
        // The stop message is pushed right after the interrupt: it's either
        // already in `pending` or (if it beat the splice) the batch's last.
        if (this.pending.length === held.length) {
          const last = taken[taken.length - 1]!;
          this.pending.push(last.content);
          this.pendingMeta.push(last.meta);
        }
        aborted = true;
        return;
      }
      let body = coalesceMessages(batch);
      if (held.length > 0) {
        body += `\n\n(Already on hold for when the running job is over, you get these back by yourself, so don't do or promise them again: ${held.map((r) => `"${r.meta.seen?.todo ?? labelFor([r.content])}"`).join(", ")})`;
      }
      const active = this.openSession(warm);
      warm = null; // the session owns it now
      this.eventLabels.push(labelFor(batch));
      this.queueTelemetryTask(batch, metas, ctxMs, context, injected);
      // Told "sure, right after this" / "ok, switching" already: no second ack, and silence afterwards isn't a bug.
      const fresh = taken.filter((r) => (r.meta.seen?.said.length ?? 0) === 0);
      beginQuickAckTask(this.opts.bot.username, [...fresh].reverse().find((r) => r.meta.chat !== null)?.meta.chat ?? null);
      const partner = getCurrentConversationPartner(this.opts.bot.username);
      active.direct = fresh.some((r) => isDirectAddress(r.content) || expectsReply(r.meta.chat?.route, r.meta.chat?.player, partner));
      active.raw = taken;
      setTaskAskers(this.opts.bot.username, playersOf(metas));
      active.batch = batch;
      // Orchestrator-only tasks (nudge / job report) must not restate what was just said (see chat.ts).
      setNearDuplicateGuard(
        this.opts.bot.username,
        batch.every((m) => m.startsWith("[orchestrator note")) ? "nudge" : batch.every((m) => m.startsWith("[orchestrator note") || isSyntheticMessage(m)) ? "report" : "off",
      );
      this.task = active;
      active.message = userMessage(context ? `${context}\n\n${body}` : body);
      active.input.push(active.message);
    } catch (err) {
      // Called fire-and-forget; a throw here (e.g. query() failing to spawn)
      // would otherwise be an unhandled rejection and kill the orchestrator.
      console.error(`[${this.opts.bot.username}] failed to start task:`, err);
    } finally {
      warm?.close(); // taken but not used (stop / shutdown while starting)
      this.taskStarting = false;
      this.startAborted = false;
      // (inside finally: the abort path leaves the try via `return`)
      if (aborted) void this.maybeStartTask();
      this.watchHeld();
    }
  }

  /** Wait (bounded) until no skill is executing in-process. */
  private async waitForToolIdle(): Promise<void> {
    const state = getBotState(this.opts.bot.username);
    if (!state) return;
    // v2: a running job's steps own the current-tool slot. A new task must not
    // wait on them or flip the stop flag; its own non-read-only tool calls
    // cancel the job first (skill-tools.ts), and a player "stop" cancels it
    // before the message even reaches the queue (npc-agent.ts).
    if (getJobRunner(this.opts.bot.username)?.isRunning()) return;
    const deadline = Date.now() + TOOL_IDLE_WAIT_MS;
    while (state.currentTool.current() && Date.now() < deadline) {
      state.cancellation.request();
      await new Promise((r) => setTimeout(r, TOOL_IDLE_POLL_MS));
    }
    const still = state.currentTool.current();
    if (still) {
      console.warn(
        `[${this.opts.bot.username}] starting next task while ${still.name} is still winding down`,
      );
    }
  }

  /** Fresh deterministic world snapshot, or null if it fails / takes too long. */
  private async worldContext(): Promise<string | null> {
    const { bot } = this.opts;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        buildAgentContext(bot),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), CONTEXT_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      console.warn(`[${bot.username}] world-context build failed:`, err);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ── Telemetry (observe-only; every path swallows its own errors) ─────────

  /** Queue an event's telemetry (aligned with `eventLabels`); starts it if it's at the head. */
  private queueTelemetryTask(
    contents: string[],
    metas: PendingMeta[],
    contextBuildMs: number | null,
    context: string | null,
    injected: boolean,
  ): void {
    try {
      this.telemetryTasks.push({
        request: clip(labelFor(contents)),
        metas,
        coalesced: contents.length,
        contextBuildMs,
        contextChars: context !== null ? context.length : null,
        contextInjected: injected,
        taskId: null,
        startedAt: 0,
        rateLimited: false,
      });
      if (this.telemetryTasks.length === 1) this.startTelemetryTask(this.telemetryTasks[0]!);
    } catch {
      // ignore
    }
  }

  private startTelemetryTask(t: TelemetryTask): void {
    const bot = this.opts.bot.username;
    const now = Date.now();
    t.startedAt = now;
    t.taskId = beginTask(bot, now);
    const chats = t.metas.map((m) => m.chat).filter((c): c is RoutedChatMeta => c !== null);
    const latest = chats[chats.length - 1] ?? null;
    const arrived = t.metas.length > 0 ? Math.min(...t.metas.map((m) => m.chat?.at ?? m.at)) : now;
    recordEvent(bot, {
      kind: "task_start",
      request: t.request,
      player: latest?.player ?? null,
      route:
        latest?.route ??
        (t.request.startsWith("(status report)")
          ? "orchestrator-note"
          : t.request.startsWith("[job ")
            ? "job-event"
            : isSyntheticMessage(t.request)
              ? "role-event"
              : "unknown"),
      sessionMode: this.mode,
      coalesced: t.coalesced,
      queueWaitMs: Math.max(0, now - arrived),
      contextBuildMs: t.contextBuildMs,
      contextChars: t.contextChars,
      ...(t.contextInjected ? {} : { contextInjected: false }),
    });
  }

  /** Close the head event's telemetry and start the next queued one (persistent mode). */
  private endTelemetryTask(fallbackTurns: number, end: TaskEndInfo): void {
    try {
      const t = this.telemetryTasks.shift();
      if (!t || !t.taskId) return;
      const bot = this.opts.bot.username;
      const counters = endTask(bot, t.taskId);
      const u = end.usage;
      recordEvent(bot, {
        kind: "task_end",
        taskId: t.taskId,
        outcome: t.rateLimited && end.outcome !== "finished" && end.outcome !== "stopped" ? "rate_limited" : end.outcome,
        subtype: end.subtype,
        turns: end.numTurns ?? fallbackTurns,
        durationMs: Date.now() - t.startedAt,
        firstReplyMs: counters?.firstReplyMs ?? null,
        ...(counters?.quickAck ? { quickAck: true } : {}),
        toolCalls: counters?.toolCalls ?? 0,
        toolFailures: counters?.toolFailures ?? 0,
        inputTokens: u?.input_tokens ?? 0,
        outputTokens: u?.output_tokens ?? 0,
        cacheReadTokens: u?.cache_read_input_tokens ?? 0,
        cacheCreateTokens: u?.cache_creation_input_tokens ?? 0,
        costUsd: u?.total_cost_usd ?? null,
      });
      const next = this.telemetryTasks[0];
      if (next && !this.stopped) this.startTelemetryTask(next);
    } catch {
      // ignore
    }
  }

  private recordRateLimit(status: string, resetsAtUnixSeconds: number | null): void {
    const head = this.telemetryTasks[0];
    if (head) head.rateLimited = true;
    recordEvent(this.opts.bot.username, {
      kind: "rate_limit",
      status,
      resetsAt: resetsAtUnixSeconds !== null ? resetsAtUnixSeconds * 1000 : null,
    });
  }

  isRateLimited(): boolean {
    return this.cooldown.isActive();
  }

  getSessionUsage(): SessionUsage {
    return { ...this.sessionUsage };
  }

  getLastTurnUsage(): TurnUsage | null {
    return this.lastTurnUsage ? { ...this.lastTurnUsage } : null;
  }

  getRateLimitInfo(): RateLimitInfo | null {
    return this.latestRateLimitInfo ? { ...this.latestRateLimitInfo } : null;
  }

  getCooldownRemainingMinutes(): number {
    return this.cooldown.remainingMinutes();
  }

  getLastTurnError(): LastTurnError | null {
    return this.lastTurnError ? { ...this.lastTurnError } : null;
  }

  /**
   * Snapshot the 5h-window picture for the dashboard. Bot-only totals are
   * always exact; absolute utilization is only available once the SDK has
   * emitted at least one `rate_limit_event` with `utilization` populated.
   * Extrapolated current utilization requires two such anchors with a
   * non-trivial delta (and assumes no other heavy Claude usage between them).
   */
  getWindowStats(): WindowStats {
    this.pruneWindow();
    const botBillableLast5h = this.sumWindow();
    const latest = this.anchors[this.anchors.length - 1] ?? null;

    let botBillableSinceLastAnchor = 0;
    if (latest) {
      botBillableSinceLastAnchor = Math.max(0, botBillableLast5h - latest.botBillableInWindow);
    }

    let estimatedBudget: number | null = null;
    let estimatedCurrentUtilization: number | null = null;
    if (this.anchors.length >= 2) {
      const a = this.anchors[this.anchors.length - 2]!;
      const b = this.anchors[this.anchors.length - 1]!;
      const dUtil = b.utilization - a.utilization;
      const dTokens = b.botBillableInWindow - a.botBillableInWindow;
      if (dUtil >= MIN_UTILIZATION_DELTA_FOR_BUDGET && dTokens > 0) {
        estimatedBudget = dTokens / dUtil;
        estimatedCurrentUtilization = b.utilization + botBillableSinceLastAnchor / estimatedBudget;
      }
    }

    return {
      botBillableLast5h,
      latestAnchor: latest ? { at: latest.at, utilization: latest.utilization } : null,
      botBillableSinceLastAnchor,
      estimatedBudget,
      estimatedCurrentUtilization,
      anchorCount: this.anchors.length,
    };
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.warmTimer);
    clearInterval(this.midActionTimer);
    this.midActionTimer = undefined;
    clearInterval(this.holdTimer);
    this.holdTimer = undefined;
    this.midAction?.abort();
    this.warm?.close();
    // In-flight events won't reach finishEvent once stopped; close their telemetry.
    while (this.telemetryTasks.length > 0) {
      this.endTelemetryTask(this.turnsThisEvent, {
        outcome: "stopped",
        subtype: "backend_stopped",
        numTurns: null,
        usage: null,
      });
      this.turnsThisEvent = 0;
    }
    this.pending = [];
    this.pendingMeta = [];
    this.resolvePendingTurn();
    // persistent: let the SDK session drain naturally. per_task: the task's
    // session would otherwise keep driving a bot that is being torn down.
    this.persistent?.input.close();
    const task = this.task;
    if (task) {
      task.closedByUs = true;
      task.input.close();
      task.query.close();
    }
  }
}

/**
 * Strip the MCP server prefix so log lines read `mineBlock(...)` instead of
 * `mcp__minecraft-skills__mineBlock(...)`. The full name still goes through
 * the SDK; this only affects the human-facing log.
 */
function shortToolName(name: string | undefined): string {
  if (!name) return "<unknown>";
  const m = /^mcp__[^_]+(?:__[^_]+)*?__([^_].*)$/.exec(name);
  if (m && m[1]) return m[1];
  // Fallback: strip up to and including the last "__".
  const idx = name.lastIndexOf("__");
  return idx >= 0 ? name.slice(idx + 2) : name;
}

/** Token usage off any `result` message (success or error), for telemetry. */
function usageOf(msg: SDKMessage): TurnUsage | null {
  const m = msg as { usage?: Partial<TurnUsage>; total_cost_usd?: number | null };
  if (!m.usage) return null;
  return {
    input_tokens: m.usage.input_tokens ?? 0,
    output_tokens: m.usage.output_tokens ?? 0,
    cache_creation_input_tokens: m.usage.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: m.usage.cache_read_input_tokens ?? 0,
    total_cost_usd: typeof m.total_cost_usd === "number" ? m.total_cost_usd : null,
  };
}

function userMessage(content: string): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  };
}

/** The players behind these messages, oldest first. */
function playersOf(metas: readonly PendingMeta[]): string[] {
  return [...new Set(metas.map((m) => m.chat?.player).filter((p): p is string => !!p))];
}

/**
 * Short human-readable label for an event, used in its outcome line: the chat
 * line(s) without the routing note, e.g. `[public chat] <Alex> get wood`.
 */
function labelFor(contents: string[]): string {
  const label = contents
    .map((c) =>
      c.startsWith("[orchestrator note") ? "(status report)" : (c.split("\n")[0] ?? "").trim(),
    )
    .join(" + ");
  return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 1)}…` : label;
}

function shortJson(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s.length > 120 ? `${s.slice(0, 120)}…` : s;
  } catch {
    return String(value);
  }
}
