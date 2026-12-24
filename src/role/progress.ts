/**
 * Role levels (v2/ROLE_PERKS.md): each role has its own XP, earned by doing things for players or next to them. The rules
 * are pure; {@link Progress} keeps the totals. What a level is worth is in src/perks/numbers.ts.
 */
import type { Job } from "../jobs/types.js";
import { BASE_HEALTH, MAX_LEVEL, REQUEST_XP_MAX, REQUEST_XP_MIN, REQUEST_XP_PER_MIN, TEAM_RADIUS, TEAM_XP_PER_MIN, XP_STEP, dropChance, extraHealth } from "../perks/numbers.js";
import { dist3 } from "./group.js";
import { ROLE_NAMES, type ChoreKind, type RoleName, type RoleObs } from "./types.js";

/** The chores that are work. Walking about, sleeping, resting and tidying up earn nothing. */
export const WORK_CHORES: ReadonlySet<ChoreKind> = new Set<ChoreKind>(["guard", "food", "cook", "gather", "store", "plot", "tend", "house", "furnish", "forage", "fence", "mine"]);

/** XP it takes to be at a level: 0, 30, 90, 180 ... */
export function xpForLevel(level: number): number {
  return (XP_STEP * level * (level - 1)) / 2;
}

export function levelOf(xp: number): number {
  let level = 1;
  while (level < MAX_LEVEL && xp >= xpForLevel(level + 1)) level++;
  return level;
}

/** For a job a player asked for. Following somebody around and sitting out the night aren't work. */
export function requestXp(job: Pick<Job, "status" | "requestedBy" | "kind" | "chore" | "startedAt" | "endedAt" | "build">, now: number): number {
  if (job.status !== "done" || !job.requestedBy || job.chore || job.kind === "follow" || job.build?.holdMode) return 0;
  const minutes = Math.max(0, (job.endedAt ?? now) - job.startedAt) / 60_000;
  return Math.min(REQUEST_XP_MAX, Math.max(REQUEST_XP_MIN, minutes * REQUEST_XP_PER_MIN));
}

/** For the role's own work: only the time a player was near counts. Mining trips usually end by being called off, so that counts too. */
export function teamXp(kind: ChoreKind, status: Job["status"], togetherMs: number): number {
  if (!WORK_CHORES.has(kind) || (status !== "done" && status !== "cancelled")) return 0;
  return (togetherMs / 60_000) * TEAM_XP_PER_MIN;
}

export function playerNear(obs: Pick<RoleObs, "self" | "visible">): boolean {
  return obs.visible.some((p) => dist3(p.pos, obs.self) <= TEAM_RADIUS);
}

/** What the level gives, in words. */
export function perkText(role: RoleName, level: number): string {
  const chance = `${Math.round(dropChance(level) * 100)}% chance of double`;
  if (role === "miner") return `${chance} ore drops`;
  if (role === "farmer") return `${chance} crops`;
  const extra = extraHealth(level);
  return `${chance} drops from mobs${extra > 0 ? `, ${(BASE_HEALTH + extra) / 2} hearts instead of ${BASE_HEALTH / 2}` : ""}`;
}

export type Levels = Partial<Record<RoleName, number>>;

export class Progress {
  private readonly xp: Levels = {};

  constructor(
    load: () => { xp?: unknown } | null,
    private readonly save: (s: { xp: Levels }) => void,
  ) {
    const saved = (load()?.xp ?? {}) as Record<string, unknown>;
    for (const r of ROLE_NAMES) {
      const n = saved[r];
      if (typeof n === "number" && Number.isFinite(n) && n > 0) this.xp[r] = n;
    }
  }

  total(role: RoleName): number {
    return this.xp[role] ?? 0;
  }

  level(role: RoleName): number {
    return levelOf(this.total(role));
  }

  /** Returns the new level when this reached one. */
  add(role: RoleName, xp: number): number | null {
    if (!(xp > 0)) return null;
    const before = this.level(role);
    this.xp[role] = Math.round((this.total(role) + xp) * 100) / 100;
    this.save({ xp: this.xp });
    const after = this.level(role);
    return after > before ? after : null;
  }
}
