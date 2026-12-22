/**
 * Hunting farm animals: which ones may be hunted (never named, leashed, ridden, baby or fenced-in ones, and enough are
 * left to breed) and the hunt itself. Used by the planner's `hunt` step and the survivalist role; not a tool of its own.
 */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { HUNTED_MOBS } from "../planner/knowledge/mobs.js";
import { getBotState } from "../state/index.js";
import { MELEE_DIST, Swinger } from "./combat.js";
import { pickUpNearby } from "./inventory.js";
import { isKept } from "./kept.js";
import { ensureMovements, type BotWithPathfinder } from "./pathfinder-config.js";
import { isCraftedBlockName } from "./structure-guard.js";
import type { SkillResult } from "./types.js";

const { goals } = pathfinderPkg;

/** Animals of a kind that must remain within {@link HERD_RADIUS}. */
export const KEEP_PER_KIND = 2;
export const HERD_RADIUS = 48;
const CHASE_MS = 25_000;
const PICKUP_RADIUS = 6;

export type PenAt = (p: Vec3) => { name: string; boundingBox?: string } | null;

const FENCE = /(_fence|_fence_gate|_wall|^iron_bars)$/;
const PEN_MAX_CELLS = 400;
/** Touching this much fencing means a pasture, even one too large (or too leaky) to walk all the way round. */
const PEN_FENCES = 6;

/**
 * Is this animal kept by someone? Walk outward from it over ground it could walk: fenced in when it can't get out and
 * crafted blocks are what stops it, or when it is surrounded by a good length of fence. A natural pit doesn't count.
 */
export function isPenned(at: PenAt, from: Vec3): boolean {
  const start = from.floored();
  const seen = new Set<string>([`${start.x},${start.y},${start.z}`]);
  const queue = [start];
  const fences = new Set<string>();
  let crafted = 0;
  const solid = (p: Vec3): boolean => at(p)?.boundingBox === "block";
  for (let i = 0; i < queue.length; i++) {
    if (seen.size > PEN_MAX_CELLS) return false;
    const p = queue[i]!;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const side = p.offset(dx, 0, dz);
      const b = at(side);
      if (b && FENCE.test(b.name)) {
        fences.add(`${side.x},${side.y},${side.z}`);
        if (fences.size >= PEN_FENCES) return true;
        crafted++;
        continue;
      }
      let next: Vec3 | null = null;
      if (solid(side)) {
        if (isCraftedBlockName(b!.name)) crafted++;
        if (!solid(side.offset(0, 1, 0)) && !solid(p.offset(0, 1, 0)) && !FENCE.test(at(side.offset(0, 1, 0))?.name ?? "")) next = side.offset(0, 1, 0);
      } else {
        next = side;
        for (let d = 0; d < 3 && !solid(next.offset(0, -1, 0)); d++) next = next.offset(0, -1, 0);
      }
      if (!next) continue;
      const k = `${next.x},${next.y},${next.z}`;
      if (!seen.has(k)) {
        seen.add(k);
        queue.push(next);
      }
    }
  }
  return crafted > 0;
}


/** Animals of `kinds` that may be hunted, nearest first, with {@link KEEP_PER_KIND} of each kind left out. */
export function huntable(bot: Bot, kinds: readonly string[], maxDist: number, exclude?: (x: number, y: number, z: number) => boolean): Entity[] {
  const me = bot.entity.position;
  const at: PenAt = (p) => bot.blockAt(p, false);
  const out: Entity[] = [];
  for (const kind of kinds) {
    const herd = Object.values(bot.entities).filter((e) => e?.name === kind && e.isValid !== false && e.position.distanceTo(me) <= HERD_RADIUS);
    const adults = herd.filter((e) => !isKept(bot, e));
    // counted over the grown ones: babies and pets can't be relied on to keep the herd going
    let spare = adults.length - KEEP_PER_KIND;
    if (spare <= 0) continue;
    for (const e of adults.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))) {
      if (spare <= 0) break;
      const p = e.position;
      if (p.distanceTo(me) > maxDist || exclude?.(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) || /water|bubble/.test(at(p.floored())?.name ?? "") || isPenned(at, p)) continue;
      out.push(e);
      spare--;
    }
  }
  return out.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/** For the planner: how many of each farm animal may be hunted around here, and how far the nearest is. */
export function huntableCounts(bot: Bot, maxDist: number, exclude?: (x: number, y: number, z: number) => boolean): Record<string, { count: number; nearest: number }> {
  const out: Record<string, { count: number; nearest: number }> = {};
  for (const e of huntable(bot, HUNTED_MOBS, maxDist, exclude)) {
    const d = Math.round(e.position.distanceTo(bot.entity.position) * 10) / 10;
    const c = (out[e.name!] ??= { count: 0, nearest: d });
    c.count++;
  }
  return out;
}

export interface HuntParams {
  kinds: readonly string[];
  maxDist: number;
  exclude?: (x: number, y: number, z: number) => boolean;
  /** Checked between kills. */
  enough: () => boolean;
}

export async function hunt(bot: Bot, { kinds, maxDist, exclude, enough }: HuntParams): Promise<SkillResult> {
  const pBot = bot as BotWithPathfinder;
  ensureMovements(pBot);
  const cancellation = getBotState(bot.username)?.cancellation;
  const stopped = (): boolean => cancellation?.isRequested() === true || !bot.entity || bot.health <= 0;
  const missed = new Set<number>();
  let kills = 0;
  const swing = new Swinger(bot);
  while (!stopped() && !enough()) {
    const target = huntable(bot, kinds, maxDist, exclude).find((e) => !missed.has(e.id));
    if (!target) break;
    const name = target.name ?? "animal";
    await swing.arm();
    pBot.pathfinder.setGoal(new goals.GoalFollow(target, MELEE_DIST), true);
    let last = Date.now();
    let where = target.position.clone();
    let hits = 0;
    let dead = false;
    while (!stopped()) {
      const live = bot.entities[target.id];
      if (!live || live.isValid === false) {
        dead = hits > 0;
        break;
      }
      where = live.position.clone();
      if (await swing.tryHit(live)) {
        hits++;
        last = Date.now();
      }
      if (Date.now() - last > CHASE_MS) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    pBot.pathfinder.setGoal(null);
    if (!dead) {
      missed.add(target.id);
      continue;
    }
    kills++;
    await new Promise((r) => setTimeout(r, 1_100)); // the carcass tips over before it drops anything
    if (stopped()) break;
    await pickUpNearby(bot, { maxDist: Math.min(16, PICKUP_RADIUS + Math.ceil(bot.entity.position.distanceTo(where))) });
    console.log(`[${bot.username}] hunted a ${name} (${hits} hit(s))`);
  }
  if (stopped()) return { ok: false, message: "hunting cancelled", state: { kills, cancelled: true } };
  if (enough()) return { ok: true, message: `hunted ${kills} animal(s)`, state: { kills } };
  return {
    ok: false,
    message: `no ${kinds.join(" / ")} left that I may hunt within ${maxDist} blocks (${kills} hunted${missed.size ? `, ${missed.size} got away` : ""}; named, fenced-in and young ones and the last ${KEEP_PER_KIND} of a kind are left alone)`,
    state: { kills },
  };
}
