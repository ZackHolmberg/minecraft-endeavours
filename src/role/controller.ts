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
import { ChoreBook, FOOD_BACKOFF_MS, GATHER_BACKOFF_MAX_MS, GATHER_BACKOFF_MS, ITEMS_KEY, type RoleView } from "./chores.js";
import { HARD_RADIUS, leashDistance } from "./group.js";
import type { RoleNote, RolePolicy } from "./policy.js";
import { WORK_CHORES, perkText, playerNear, requestXp, teamXp, type Progress } from "./progress.js";
import { SurvivalistPolicy } from "./survivalist/policy.js";
import { updateGained } from "./tidy.js";
import type { Chore, P3, RoleName, RoleObs, SeenPlayer } from "./types.js";

export { HUNGRY_EVENT_GAP_MS, LOST_EVENT_AFTER_MS, LOST_EVENT_GAP_MS } from "./survivalist/policy.js";

/** After "stop" the role does nothing on its own for this long (or until it is set again). */
export const STOP_STAND_DOWN_MS = 10 * 60_000;
/** Settle time after a requested job or a Haiku task before the role moves again, so the bot isn't off mid-conversation. */
export const RESUME_GRACE_MS = 8_000;
/** Idle time after a wander: a random value in this range. */
export const WANDER_REST_MS: readonly [number, number] = [20_000, 60_000];
/** Breather between two item chores. */
export const ITEMS_REST_MS: readonly [number, number] = [5_000, 25_000];

const GUARD_REST_MS = 1_000;
const SETTLED_REST_MS = 10_000;
/** On its way somewhere safe: only what is right on top of the bot is worth stopping for. */
const HEADING_BACK: ReadonlySet<Chore["kind"]> = new Set(["return", "home"]);
export const JOIN_GRACE_MS = 8_000;
/** Longest gap between two ticks that still counts as time spent together. */
const TOGETHER_STEP_MS = 5_000;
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
  /** The roles besides the survivalist (they need a live bot). */
  policies?: readonly RolePolicy[];
  /** Role levels (v2/ROLE_PERKS.md); without it the role has none. */
  progress?: Progress;
  /** The role or its level changed: the server has to know. */
  perksChanged?: () => void;
  /** Whether the server gives the bonuses that go with a level. */
  perksActive?: () => boolean;
  now?: () => number;
  rand?: () => number;
}

interface Active {
  chore: Chore;
  startedAt: number;
  over: Promise<void>;
  /** What was in the bag when it began. */
  had: Record<string, number>;
  /** The role it was begun for; that one gets the credit. */
  role: RoleName | null;
  /** Time worked with a player near. */
  togetherMs: number;
}

export class RoleController {
  private state: RoleState;
  private readonly policies: ReadonlyMap<RoleName, RolePolicy>;
  private readonly book = new ChoreBook();
  private active: Active | null = null;
  private ticking = false;
  private disposed = false;
  private busyUntil = 0;
  private firstSeenAt: number | null = null;
  private noticeAt = 0;
  private lastStepAt = 0;
  /** A level reached, not told yet. It comes with the end of a job, and in one breath with that the model only talks about the job. */
  private levelNews: string | null = null;
  /** What the role's own chores brought in and is still in the bag. */
  private readonly gained: Record<string, number> = {};
  private standDownUntil = 0;
  private statusText = "";
  private readonly now: () => number;
  private readonly rand: () => number;

  constructor(private readonly deps: RoleDeps) {
    this.now = deps.now ?? Date.now;
    this.rand = deps.rand ?? Math.random;
    this.state = deps.load() ?? { role: null, since: 0 };
    this.policies = new Map([new SurvivalistPolicy(), ...(deps.policies ?? [])].map((p): [RoleName, RolePolicy] => [p.name, p]));
    if (this.state.role) console.log(`[${deps.username}] role: ${this.state.role} (resumed)`);
  }

  role(): RoleName | null {
    return this.state.role;
  }

  private policy(): RolePolicy | null {
    return (this.state.role && this.policies.get(this.state.role)) || null;
  }

  /** Where the role's farm or home is, in words; null when it has none. */
  place(): string | null {
    return this.policy()?.place?.() ?? null;
  }

  /** The level of the role that is on, 0 when there is none. */
  level(): number {
    const { role } = this.state;
    return role && this.deps.progress ? this.deps.progress.level(role) : 0;
  }

  /** "level 3 (15% chance of double ore drops)", for the context block; null without a role or levels. */
  levelText(): string | null {
    const { role } = this.state;
    const level = this.level();
    if (!role || level === 0) return null;
    return `level ${level}${this.deps.perksActive?.() ? ` (${perkText(role, level)})` : ""}`;
  }

  /** A job somebody asked for ended: finishing it counts towards the role that is on. */
  creditRequest(job: Job): void {
    this.earn(this.state.role, requestXp(job, this.now()), "request");
  }

  private earn(role: RoleName | null, xp: number, why: string): void {
    const { progress } = this.deps;
    if (!role || !progress || !(xp > 0)) return;
    const reached = progress.add(role, xp);
    this.deps.record({ kind: "role_xp", role, xp: Math.round(xp * 100) / 100, total: progress.total(role), level: progress.level(role), why });
    if (reached === null) return;
    if (role === this.state.role) this.deps.perksChanged?.();
    this.levelNews = `[role] level up: you're a level ${reached} ${role} now${this.deps.perksActive?.() ? ` (${perkText(role, reached)})` : ""}, from working with the players`;
  }

  /** What the role is doing right now, for the context block; null when no role is on. */
  status(): string | null {
    if (!this.state.role) return null;
    const doing = this.active ? this.active.chore.label : this.statusText || (this.state.role === "survivalist" ? "idle near the group" : "about to start");
    const place = this.place();
    return place ? `${doing} (${place})` : doing;
  }

  /** `at`: the spot a player named for it (farm, home); only means something to the roles that are tied to one. */
  async setRole(role: RoleName | null, at: P3 | null = null): Promise<void> {
    const changed = role !== this.state.role;
    this.state = { role, since: this.now() };
    this.deps.save(this.state);
    this.standDownUntil = 0;
    this.statusText = "";
    this.book.clear();
    this.policy()?.start(at);
    if (changed) this.deps.perksChanged?.();
    console.log(`[${this.deps.username}] role: ${role ?? "none"}${at ? ` at ${Math.round(at.x)}, ${Math.round(at.y)}, ${Math.round(at.z)}` : ""}`);
    if (!this.active) return;
    // a chore of the old role, or for the old spot, has no point any more (a fight is always finished)
    if (!role) await this.deps.runner.cancel("role switched off");
    else if ((changed || at) && this.active.chore.kind !== "guard" && this.deps.runner.isChoreRunning()) await this.deps.runner.cancel("new instructions for the role");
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
    const since = Math.min(now - this.lastStepAt, TOGETHER_STEP_MS);
    this.lastStepAt = now;
    if (this.active && WORK_CHORES.has(this.active.chore.kind) && playerNear(obs)) this.active.togetherMs += Math.min(since, now - this.active.startedAt);
    const policy = this.policy();
    if (!policy) return;
    const view = policy.view({ now, obs, lastTalkAt: this.deps.lastTalkAt(), gained: this.gained });
    const { anchor } = view;
    const members = anchor.kind === "group" && policy.guardsPlayers ? anchor.members : [];
    this.send(policy.notes(view, this.deps.runner.hasRequestedJob() || now < this.standDownUntil));

    const hard = this.hardPause(obs, now);
    if (this.levelNews && !hard && this.active?.chore.kind !== "guard" && !this.softPause(now)) {
      this.event("level_up", this.levelNews);
      this.levelNews = null;
    }
    if (!hard && this.active?.chore.kind !== "guard") {
      const threat = this.deps.threat(members);
      if (threat && (threat.urgent || !this.active || !HEADING_BACK.has(this.active.chore.kind)) && this.book.ready("guard", now)) {
        if (this.active) {
          const { over } = this.active;
          await this.deps.runner.cancel(threat.label);
          await over;
        }
        return this.begin({ kind: "guard", key: "guard", label: threat.label }, view);
      }
    }

    if (!hard && policy.notices && this.active?.chore.kind !== "guard" && now >= this.noticeAt && now >= (this.firstSeenAt ?? 0) + JOIN_GRACE_MS && anchor.kind === "group" && !this.deps.agentBusy()) {
      this.noticeAt = now + NOTICE_EVERY_MS;
      const text = await this.deps.notice?.(anchor.members, now);
      if (text) this.event("noticed", text);
    }

    if (this.active) {
      const c = this.active.chore;
      const dist = leashDistance(obs.self, anchor);
      const better = c.kind === "guard" ? null : policy.preempt(view, this.book, c);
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
    const asks = policy.idleNotes(view, this.book);
    this.send(asks);
    if (asks.some((n) => n.wait)) return; // for an answer
    this.statusText = policy.idleText(view);
    const chore = policy.select(view, this.book);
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
    const started = await this.deps.runner.startChore(chore.label, this.policy()?.work?.(chore, view) ?? this.deps.work(chore, view));
    if (!started.ok) return; // a request got in first: the next tick sees it
    updateGained(this.gained, null, view.obs.inventory);
    const active: Active = { chore, startedAt: view.now, over: Promise.resolve(), had: view.obs.inventory, role: this.state.role, togetherMs: 0 };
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
      if (chore.backoff) this.book.ended(chore.key, now, job.status === "done", ...chore.backoff);
      else if (gather) this.book.ended(chore.key, now, job.status === "done", chore.kind === "food" ? FOOD_BACKOFF_MS : GATHER_BACKOFF_MS, chore.kind === "food" ? undefined : GATHER_BACKOFF_MAX_MS);
      else this.book.ended(chore.key, now, job.status === "done");
      if (job.status === "done" && chore.restMs) this.book.rest(chore.key, now, chore.restMs);
      if (gather) this.book.rest(ITEMS_KEY, now, ITEMS_REST_MS[0] + this.rand() * (ITEMS_REST_MS[1] - ITEMS_REST_MS[0]));
    }
    if (gather && job.status === "done" && chore.goals?.[0]?.item === "iron_pickaxe") this.event("milestone", "[role] milestone: I just made myself an iron pickaxe");
    if (chore.kind === "guard") this.book.rest(chore.key, now, GUARD_REST_MS); // never a tight loop, whatever went wrong
    if (job.status === "done" && (chore.kind === "sleep" || chore.kind === "inside" || chore.kind === "tidy")) this.book.rest(chore.key, now, SETTLED_REST_MS);
    if (chore.kind === "wander" && job.status === "done") {
      const [lo, hi] = WANDER_REST_MS;
      this.book.rest(chore.key, now, lo + this.rand() * (hi - lo));
    }
    const note = this.policy()?.ended?.(chore, job, now);
    if (note) this.send([note]);
    this.deps.record({
      kind: "role_chore",
      phase: "end",
      chore: chore.kind,
      label: chore.label,
      outcome: job.status === "failed" ? `failed: ${job.failure?.kind ?? "internal"} — ${job.failure?.detail ?? ""}`.slice(0, 200) : job.status,
      durationMs: now - active.startedAt,
    });
    this.earn(active.role, teamXp(chore.kind, job.status, active.togetherMs), chore.kind);
  }

  private send(notes: readonly RoleNote[]): void {
    for (const n of notes) this.event(n.event, n.text);
  }

  private event(what: string, text: string): void {
    this.deps.record({ kind: "role_event", event: what, detail: text.slice(0, 200) });
    this.deps.notify(text);
  }
}
