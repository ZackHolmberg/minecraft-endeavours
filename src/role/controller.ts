/**
 * RoleController (v2/SURVIVALIST.md): one per bot connection. On a tick it reads the bot, keeps the group anchor, and
 * either watches the chore that is running or picks the next one and starts it as a job. All world access is injected,
 * so the state machine is testable without a bot.
 *
 * It never competes with a player: a requested job or a Haiku task in flight pauses it (a chore that is already running
 * goes on until something actually needs the bot; any job start or non-exempt tool cancels it), and a "stop" stands it
 * down for {@link STOP_STAND_DOWN_MS}.
 */
import type { ChoreWork } from "../jobs/runner.js";
import type { Job } from "../jobs/types.js";
import type { TelemetryInput } from "../observability/telemetry.js";
import { ChoreBook, FOOD_BACKOFF_MS, FOOD_WAIT_MS, GATHER_BACKOFF_MAX_MS, GATHER_BACKOFF_MS, ITEMS_KEY, nightChore, pickupChore, recovering, selectChore, type RoleView } from "./chores.js";
import { GroupTracker, HARD_RADIUS, SOFT_RADIUS, leashDistance, type Anchor } from "./group.js";
import { FOOD_ASK } from "./needs.js";
import { surplus, updateGained } from "./tidy.js";
import type { Chore, RoleName, RoleObs, SeenPlayer } from "./types.js";

/** After "stop" the role does nothing on its own for this long (or until it is set again). */
export const STOP_STAND_DOWN_MS = 10 * 60_000;
/** Settle time after a requested job or a Haiku task before the role moves again, so the bot isn't off mid-conversation. */
export const RESUME_GRACE_MS = 8_000;
/** Idle time after a wander: a random value in this range. */
export const WANDER_REST_MS: readonly [number, number] = [20_000, 60_000];
/** Breather between two item chores. */
export const ITEMS_REST_MS: readonly [number, number] = [5_000, 25_000];
/** The group must be out of view this long before the model hears about it, and at most once per {@link LOST_EVENT_GAP_MS}. */
export const LOST_EVENT_AFTER_MS = 90_000;
export const LOST_EVENT_GAP_MS = 10 * 60_000;
/** Ask for food at most this often; food that lands near the bot in that time is taken as the answer. */
export const HUNGRY_EVENT_GAP_MS = 10 * 60_000;

const GUARD_REST_MS = 1_000;
const SETTLED_REST_MS = 10_000;
/** Chores that can wait until morning. */
const ORDINARY: ReadonlySet<Chore["kind"]> = new Set(["wander", "gather", "food", "cook", "tidy"]);
export const JOIN_GRACE_MS = 8_000;
/** How often to look around for something worth mentioning. */
const NOTICE_EVERY_MS = 4_000;

export interface RoleState {
  role: RoleName | null;
  /** Epoch ms the role was set. */
  since: number;
}

/** The parts of the JobRunner the role uses. */
export interface ChoreRunner {
  isRunning(): boolean;
  isChoreRunning(): boolean;
  hasRequestedJob(): boolean;
  startChore(label: string, work: ChoreWork): Promise<{ ok: true; ended: Promise<Job> } | { ok: false; message: string }>;
  cancel(reason: string): Promise<void>;
}

export interface RoleDeps {
  username: string;
  runner: ChoreRunner;
  /** Null while the bot is not in the world (connecting, dead). */
  observe: () => RoleObs | null;
  /** A Haiku task is in flight, or one of its tools is running outside a job. */
  agentBusy: () => boolean;
  /** One of the model's own tools has the bot's hands (part of {@link agentBusy}, but also keeps the guard out). */
  toolRunning: () => boolean;
  /** Something near the bot that needs fighting or avoiding right now. */
  threat: (members: readonly SeenPlayer[]) => { label: string; urgent: boolean } | null;
  lastTalkAt: () => number;
  /** Something new in sight worth telling the model about (rate-limited and remembered by the implementation). */
  notice?: (members: readonly SeenPlayer[], now: number) => Promise<string | null>;
  /** The bot-bound work for a chore. */
  work: (chore: Chore, view: RoleView) => ChoreWork;
  /** Queue an event for the model. */
  notify: (text: string) => void;
  record: (e: TelemetryInput) => void;
  load: () => RoleState | null;
  save: (s: RoleState) => void;
  now?: () => number;
  rand?: () => number;
}

interface Active {
  chore: Chore;
  startedAt: number;
  over: Promise<void>;
  /** What was in the bag when it began. */
  had: Record<string, number>;
}

export class RoleController {
  private state: RoleState;
  private readonly group = new GroupTracker();
  private readonly book = new ChoreBook();
  private active: Active | null = null;
  private ticking = false;
  private disposed = false;
  private busyUntil = 0;
  private firstSeenAt: number | null = null;
  private noticeAt = 0;
  /** What the role's own chores brought in and is still in the bag. */
  private readonly gained: Record<string, number> = {};
  private standDownUntil = 0;
  private lostEventAt = -Infinity;
  private hungryEventAt = -Infinity;
  private statusText = "";
  private anchor: Anchor = { kind: "none" };
  private readonly now: () => number;
  private readonly rand: () => number;

  constructor(private readonly deps: RoleDeps) {
    this.now = deps.now ?? Date.now;
    this.rand = deps.rand ?? Math.random;
    this.state = deps.load() ?? { role: null, since: 0 };
    if (this.state.role) console.log(`[${deps.username}] role: ${this.state.role} (resumed)`);
  }

  role(): RoleName | null {
    return this.state.role;
  }

  /** What the role is doing right now, for the context block; null when no role is on. */
  status(): string | null {
    if (!this.state.role) return null;
    return this.active ? this.active.chore.label : this.statusText || "idle near the group";
  }

  async setRole(role: RoleName | null): Promise<void> {
    this.state = { role, since: this.now() };
    this.deps.save(this.state);
    this.standDownUntil = 0;
    this.lostEventAt = -Infinity;
    this.hungryEventAt = -Infinity;
    this.statusText = "";
    this.book.clear();
    console.log(`[${this.deps.username}] role: ${role ?? "none"}`);
    if (!role && this.active) await this.deps.runner.cancel("role switched off");
  }

  /** A player said stop: end the chore and stay put for a while. */
  noteStop(): void {
    if (!this.state.role) return;
    this.standDownUntil = this.now() + STOP_STAND_DOWN_MS;
    console.log(`[${this.deps.username}] role: standing down for ${STOP_STAND_DOWN_MS / 60_000} min (stop)`);
    if (this.active && this.deps.runner.isChoreRunning()) void this.deps.runner.cancel("stopped");
  }

  dispose(): void {
    this.disposed = true;
  }

  async tick(): Promise<void> {
    if (this.ticking || this.disposed || !this.state.role) return;
    this.ticking = true;
    try {
      await this.step();
    } catch (err) {
      console.warn(`[${this.deps.username}] role tick failed:`, err);
    } finally {
      this.ticking = false;
    }
  }

  private async step(): Promise<void> {
    const obs = this.deps.observe();
    if (!obs) return;
    const now = this.now();
    // chunks and entities trickle in after a join: judging "nothing here" now would be wrong
    if (this.firstSeenAt === null) {
      this.firstSeenAt = now;
      this.busyUntil = now + JOIN_GRACE_MS;
    }
    this.anchor = this.group.update(now, obs.visible, obs.online, obs.partner);
    const sinceAsked = now - this.hungryEventAt;
    const view: RoleView = { now, obs, anchor: this.anchor, lastTalkAt: this.deps.lastTalkAt(), askedForFood: sinceAsked < HUNGRY_EVENT_GAP_MS, awaitingFood: sinceAsked < FOOD_WAIT_MS, surplus: surplus(obs.inventory, this.gained, obs.freeSlots) };
    this.maybeNotifyLost(now);

    const hard = this.hardPause(obs, now);
    if (!hard && this.active?.chore.kind !== "guard") {
      const threat = this.deps.threat(this.anchor.kind === "group" ? this.anchor.members : []);
      // on the way back to the group only what is right on top of the bot is worth stopping for
      if (threat && (threat.urgent || this.active?.chore.kind !== "return") && this.book.ready("guard", now)) {
        if (this.active) {
          const { over } = this.active;
          await this.deps.runner.cancel(threat.label);
          await over;
        }
        return this.begin({ kind: "guard", key: "guard", label: threat.label }, view);
      }
    }

    if (!hard && this.active?.chore.kind !== "guard" && now >= this.noticeAt && now >= (this.firstSeenAt ?? 0) + JOIN_GRACE_MS && this.anchor.kind === "group" && !this.deps.agentBusy()) {
      this.noticeAt = now + NOTICE_EVERY_MS;
      const text = await this.deps.notice?.(this.anchor.members, now);
      if (text) this.event("noticed", text);
    }

    if (this.active) {
      const c = this.active.chore;
      const dist = leashDistance(obs.self, this.anchor);
      const better = ORDINARY.has(c.kind) ? nightChore(view, this.book) ?? pickupChore(view, this.book) : null;
      if (better && this.deps.runner.isChoreRunning()) return void (await this.deps.runner.cancel(better.label));
      if (c.kind !== "return" && c.kind !== "guard" && dist > HARD_RADIUS && this.deps.runner.isChoreRunning()) {
        console.log(`[${this.deps.username}] role: dropping "${c.label}", the group is ${Number.isFinite(dist) ? `${Math.round(dist)} blocks away` : "out of view"}`);
        await this.deps.runner.cancel("the group moved away");
      }
      return; // `begin` clears `active` when the job ends
    }

    const paused = hard ?? this.softPause(now);
    if (paused) {
      this.statusText = paused;
      return;
    }
    if (this.maybeAskForFood(obs, now)) return; // and wait for an answer
    this.statusText = this.anchor.kind === "none" ? "nobody around, waiting" : obs.shelter === "in" ? "inside with the group for the night" : recovering(obs) ? "badly hurt, resting near the group" : "idle near the group";
    const chore = selectChore(view, this.book);
    if (chore) await this.begin(chore, view);
  }

  /** Reasons to do nothing at all, not even guard: the bot belongs to somebody else's request, or can't act. */
  private hardPause(obs: RoleObs, now: number): string | null {
    if (this.deps.runner.hasRequestedJob()) {
      this.busyUntil = now + RESUME_GRACE_MS;
      return "paused while you work on a player's request";
    }
    if (this.deps.toolRunning()) {
      this.busyUntil = now + RESUME_GRACE_MS;
      return "paused while you deal with a message";
    }
    if (obs.creative) return "paused in creative mode";
    if (obs.sleeping) return "asleep";
    if (now < this.standDownUntil) return "standing down (a player said stop); set the role again to resume at once";
    return null;
  }

  /** Reasons not to start a chore, though a mob would still be dealt with. */
  private softPause(now: number): string | null {
    if (this.deps.agentBusy()) {
      this.busyUntil = now + RESUME_GRACE_MS;
      return "paused while you deal with a message";
    }
    return now < this.busyUntil ? "about to carry on" : null;
  }

  private async begin(chore: Chore, view: RoleView): Promise<void> {
    const started = await this.deps.runner.startChore(chore.label, this.deps.work(chore, view));
    if (!started.ok) return; // a request got in first: the next tick sees it
    updateGained(this.gained, null, view.obs.inventory);
    const active: Active = { chore, startedAt: view.now, over: Promise.resolve(), had: view.obs.inventory };
    active.over = started.ended.then((job) => this.ended(active, job));
    this.active = active;
    this.deps.record({ kind: "role_chore", phase: "start", chore: chore.kind, label: chore.label, outcome: null, durationMs: 0 });
  }

  private ended(active: Active, job: Job): void {
    if (this.active === active) this.active = null;
    const now = this.now();
    const { chore } = active;
    // cancelled = somebody needed the bot (or the leash did); that says nothing about the chore itself
    const gather = chore.kind === "gather" || chore.kind === "food" || chore.kind === "cook";
    if (gather) {
      const after = this.deps.observe()?.inventory;
      if (after) updateGained(this.gained, active.had, after);
    }
    if (job.status === "done" || job.status === "failed") {
      if (gather) this.book.ended(chore.key, now, job.status === "done", chore.kind === "food" ? FOOD_BACKOFF_MS : GATHER_BACKOFF_MS, chore.kind === "food" ? undefined : GATHER_BACKOFF_MAX_MS);
      else this.book.ended(chore.key, now, job.status === "done");
      if (gather) this.book.rest(ITEMS_KEY, now, ITEMS_REST_MS[0] + this.rand() * (ITEMS_REST_MS[1] - ITEMS_REST_MS[0]));
    }
    if (gather && job.status === "done" && chore.goals?.[0]?.item === "iron_pickaxe") this.event("milestone", "[role] milestone: I just made myself an iron pickaxe");
    if (chore.kind === "guard") this.book.rest(chore.key, now, GUARD_REST_MS); // never a tight loop, whatever went wrong
    if (job.status === "done" && (chore.kind === "sleep" || chore.kind === "inside" || chore.kind === "tidy")) this.book.rest(chore.key, now, SETTLED_REST_MS);
    if (chore.kind === "wander" && job.status === "done") {
      const [lo, hi] = WANDER_REST_MS;
      this.book.rest(chore.key, now, lo + this.rand() * (hi - lo));
    }
    this.deps.record({
      kind: "role_chore",
      phase: "end",
      chore: chore.kind,
      label: chore.label,
      outcome: job.status === "failed" ? `failed: ${job.failure?.kind ?? "internal"} — ${job.failure?.detail ?? ""}`.slice(0, 200) : job.status,
      durationMs: now - active.startedAt,
    });
  }

  private maybeNotifyLost(now: number): void {
    const a = this.anchor;
    if (a.kind !== "lost" || now - a.since < LOST_EVENT_AFTER_MS || now - this.lostEventAt < LOST_EVENT_GAP_MS) return;
    if (this.deps.runner.hasRequestedJob() || now < this.standDownUntil) return; // away on an errand, or told to stay
    this.lostEventAt = now;
    this.event("lost", `[role] lost the group: ${a.name} went out of view ${Math.round((now - a.since) / 1000)}s ago near ${fmt(a.lastSeen)} and I looked there`);
  }

  /** Only once it has looked and found nothing (the food chore is backing off). */
  private maybeAskForFood(obs: RoleObs, now: number): boolean {
    if (obs.food > FOOD_ASK || obs.foodHeld > 0 || this.anchor.kind !== "group" || this.book.ready("food", now) || now - this.hungryEventAt < HUNGRY_EVENT_GAP_MS) return false;
    this.hungryEventAt = now;
    this.event("hungry", `[role] hungry: food ${Math.round(obs.food)}/20, nothing to eat on me and no animals I may hunt within ${SOFT_RADIUS} blocks. Only ask the players in chat; don't hunt or gather for this (I keep looking by myself, and I pick up food that is tossed to me)`);
    return true;
  }

  private event(what: string, text: string): void {
    this.deps.record({ kind: "role_event", event: what, detail: text.slice(0, 200) });
    this.deps.notify(text);
  }
}

const fmt = (p: { x: number; y: number; z: number }): string => `${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)}`;
