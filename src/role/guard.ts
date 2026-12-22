/**
 * Whom the guard fights (pure). Dog-like: everything is gated on the BOT's own distance to the mob first, so it never
 * runs back across the leash to help. The fight itself is in guard-fight.ts.
 */
import { dist3 } from "./group.js";
import type { P3 } from "./types.js";

/** A mob further from the bot than this triggers nothing, whoever it is hitting. */
export const ENGAGE_RADIUS = 16;
/** A hostile this close to a group member or the bot is a threat. */
export const PROTECT_RADIUS = 8;
/** ... and this close for one that shoots: it stops well outside the other radius and fires from there. */
export const SHOOTER_RADIUS = 12;
/** One that is hurting the bot itself is dealt with from this far: standing there is what kills. */
export const SELF_HURT_RADIUS = 20;
/** Optional (off by default): come from this far for a player who is about to die ... */
export const RESCUE_RADIUS = 24;
/** ... at or below this health. */
export const RESCUE_HEALTH = 6;
/** Below this, a thrown trident (8 damage) or two is too many to walk into. */
const TRIDENT_HEALTH = 14;
/** The victim name for "it hurt the bot". */
export const ME = "me";
/** A mob that hurt a player this recently is a threat wherever it stands (inside the engage radius). */
export const HURT_MEMORY_MS = 5_000;
/** Break off once the fight has moved this far from whoever is being protected. */
export const CHASE_DIST = 12;
/** One that shoots backs away while it does, and starts further out: more room, or the fight ends at its first step back. */
export const SHOOTER_CHASE_DIST = 20;
/** A mob that came for the bot itself drifts as they trade blows: only the leash matters then. */
export const SELF_DEFENCE_DIST = 28;
/** ... or when no blow has landed for this long. */
export const CHASE_MS = 10_000;
/** At or below this health the bot falls back to the players instead of fighting. */
export const RETREAT_HEALTH = 8;
/** A mob on the bot's heels is dealt with even while it walks back to the group. */
export const POINT_BLANK = 4;

/** Categorised "hostile" by the game data but not something to hit. */
const NOT_A_MOB_TO_FIGHT = new Set(["strider", "end_crystal", "giant"]);
/** Too strong, or can't be fought with a sword: keep away. */
const FLEE_FROM = new Set(["warden", "wither", "ender_dragon", "elder_guardian"]);
/** Only hostile to someone who provoked them (or, for spiders, in the dark): left alone until they hurt a player. */
const NEUTRAL = new Set(["enderman", "zombified_piglin", "piglin"]);
const NEUTRAL_BY_DAY = new Set(["spider", "cave_spider"]);
const SHOOTERS = new Set(["skeleton", "stray", "bogged", "parched", "pillager", "witch"]);
/** Out of a sword's reach most of the time: only fought when they come close. */
const HARD_TO_REACH = new Set(["ghast", "phantom", "vex", "blaze", "shulker", "guardian", "breeze"]);

export interface MobInfo {
  id: number;
  name: string;
  /** minecraft-data category says hostile. */
  hostile: boolean;
  pos: P3;
  /** Named by a player, or sitting in a boat / minecart: somebody keeps it. */
  kept: boolean;
  /** No solid block between it and the bot, or it and a player. */
  seen: boolean;
  /** Holds a trident: throws it from 10 blocks off, for 8 damage. */
  trident?: boolean;
  inWater?: boolean;
}

export interface Hurt {
  attackerId: number;
  /** A player's name, or {@link ME}. */
  victim: string;
  at: number;
}

export interface GuardView {
  now: number;
  self: P3;
  health: number;
  members: readonly { name: string; pos: P3; health?: number }[];
  /** The rescue exception is switched on. */
  rescue?: boolean;
  mobs: readonly MobInfo[];
  hurts: readonly Hurt[];
  daytime: boolean;
  /** Mobs given up on for now; `hurtAt` = when it last hurt somebody, which counts only if that was afterwards. */
  ignore?: (id: number, hurtAt?: number) => boolean;
}

export type GuardAction =
  | { kind: "fight"; mob: MobInfo; protect: string | null; why: string }
  | { kind: "flee"; mob: MobInfo; why: string };

/** Fair game: hostile, not kept by someone, and not a neutral mob minding its own business. */
export function isThreatKind(m: MobInfo, hurtSomeone: boolean, daytime: boolean): boolean {
  if (!m.hostile || NOT_A_MOB_TO_FIGHT.has(m.name)) return false;
  if (hurtSomeone) return true;
  if (m.kept || NEUTRAL.has(m.name)) return false;
  return !(daytime && NEUTRAL_BY_DAY.has(m.name));
}

export function decideGuard(v: GuardView): GuardAction | null {
  let best: { action: GuardAction; score: number } | null = null;
  for (const mob of v.mobs) {
    const fromBot = dist3(v.self, mob.pos);
    const hurt = v.hurts.find((h) => h.attackerId === mob.id && v.now - h.at <= HURT_MEMORY_MS);
    const dying = v.rescue === true && hurt !== undefined && v.health > RETREAT_HEALTH && v.members.some((m) => m.name === hurt.victim && (m.health ?? 20) <= RESCUE_HEALTH);
    if (fromBot > (hurt?.victim === ME ? SELF_HURT_RADIUS : dying ? RESCUE_RADIUS : ENGAGE_RADIUS)) continue;
    if (!isThreatKind(mob, hurt !== undefined, v.daytime)) continue;
    if (FLEE_FROM.has(mob.name)) return { kind: "flee", mob, why: `${mob.name} nearby` };
    if (!mob.seen && !hurt) continue;
    if (HARD_TO_REACH.has(mob.name) && fromBot > POINT_BLANK) continue;
    if (v.ignore?.(mob.id, hurt?.at) && v.health > RETREAT_HEALTH) continue;
    // a trident is thrown from out of a sword's reach, mostly from the water: get away, unless it is right here or at a player
    const forPlayer = hurt !== undefined && hurt.victim !== ME && !mob.inWater;
    if (mob.trident && (hurt || fromBot <= SHOOTER_RADIUS) && !((fromBot <= POINT_BLANK || forPlayer) && v.health >= TRIDENT_HEALTH)) return { kind: "flee", mob, why: "it throws a trident" };
    if (mob.name === "drowned" && mob.inWater && fromBot > POINT_BLANK && !hurt) continue; // let it come out

    let protect: string | null = null;
    let near = fromBot;
    for (const m of v.members) {
      const d = dist3(m.pos, mob.pos);
      if (d < near) {
        near = d;
        protect = m.name;
      }
    }
    if (hurt?.victim === ME) protect = null;
    else if (hurt) protect = v.members.some((m) => m.name === hurt.victim) ? hurt.victim : protect;
    else if (near > (SHOOTERS.has(mob.name) ? SHOOTER_RADIUS : PROTECT_RADIUS)) continue;

    // hurt and outnumbered: a mob on us (or one we'd have to run at) is a reason to fall back, not to fight
    if (v.health <= RETREAT_HEALTH) return { kind: "flee", mob, why: `low health (${Math.round(v.health)}/20)` };
    const score = (hurt ? 100 : 0) - near - fromBot * 0.25;
    if (!best || score > best.score) best = { action: { kind: "fight", mob, protect, why: hurt ? `it hurt ${hurt.victim}` : protect ? `it is ${Math.round(near)} blocks from ${protect}` : "it is close to me" }, score };
  }
  return best?.action ?? null;
}

/** How far from the protected player this one may lead the bot. */
export const shoots = (mobName: string): boolean => SHOOTERS.has(mobName);
export const chaseDist = (mobName: string): number => (SHOOTERS.has(mobName) ? SHOOTER_CHASE_DIST : CHASE_DIST);

/** Stop chasing: too far from the one being protected (`maxDist`), or nothing has landed for a while. */
export function chaseOver(mob: P3, protectedPos: P3, sinceProgressMs: number, maxDist = CHASE_DIST): boolean {
  return dist3(mob, protectedPos) > maxDist || sinceProgressMs > CHASE_MS;
}

/** Recent "mob X hurt player Y" reports, fed by the entityHurt event. */
export class HurtLog {
  private list: Hurt[] = [];
  note(h: Hurt): void {
    this.list = [...this.list.filter((x) => x.attackerId !== h.attackerId && h.at - x.at <= HURT_MEMORY_MS), h];
  }
  recent(now: number): Hurt[] {
    return this.list.filter((h) => now - h.at <= HURT_MEMORY_MS);
  }
}

/** Mobs given up on (unreachable, chased too far), each for a while or until it hurts somebody again. */
export class IgnoreList {
  private list = new Map<number, { since: number; until: number }>();
  add(id: number, untilMs: number, since = Date.now()): void {
    this.list.set(id, { since, until: untilMs });
  }
  has(id: number, now: number, hurtAt = -Infinity): boolean {
    const e = this.list.get(id);
    if (e === undefined) return false;
    if (now < e.until && hurtAt <= e.since) return true;
    this.list.delete(id);
    return false;
  }
}
