/**
 * Routes from the real pathfinder: `planRoute` asks it for the path `goTo` would walk (same target, same movement
 * rules: digging only soft natural blocks, or rock with a good enough tool; never placing blocks) and describes the
 * path without moving. `GoalOpenSky` is the "surface" target both use: the nearest cell with nothing solid overhead,
 * i.e. out of a cave, tunnel or pit.
 *
 * Why not answer route questions from `inspect`: its terrain look is straight lines from the bot, made to describe
 * the land around (and give an opinion on it). A cave that bends, or a shaft a few blocks off a line, is invisible to
 * it, so "how do we get out?" answered from inspect was a guess (seen live: "no open sky within reach" in a cave the
 * player walked out of).
 */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { compassOf, isLeaves, isSolidName, skyAbove, type LookAt } from "./look.js";
import type { BotWithPathfinder } from "./pathfinder-config.js";

const { goals } = pathfinderPkg;
type Goal = InstanceType<typeof goals.Goal>;
type Move = Parameters<Goal["isEnd"]>[0];

interface Point { x: number; y: number; z: number }

/** How far above the bot the surface estimate looks for the top of the rock. */
const SURFACE_SCAN_UP = 160;
/** Route summary: steps per direction sample (a staircase or a zigzag reads as one direction). */
const LEG_SAMPLE = 4;
const MAX_LEGS = 6;

/** Rough height of the surface over `from`: one above the highest solid block in its column (leaves don't count). */
export function estimateSurfaceY(at: LookAt, from: Point): number {
  const x = Math.floor(from.x);
  const y = Math.floor(from.y);
  const z = Math.floor(from.z);
  let top: number | null = null;
  for (let cy = y + 1; cy <= y + SURFACE_SCAN_UP; cy++) {
    const b = at(new Vec3(x, cy, z));
    if (!b) break; // past the build limit
    if (isSolidName(b.name) && !isLeaves(b.name)) top = cy;
  }
  return top === null ? y : top + 1;
}

/**
 * Goal: stand anywhere with open sky overhead. The heuristic is the height still to climb toward the surface over
 * the start (`surfaceY`), so the search leans upward but still finds a cave mouth at the same level.
 */
export class GoalOpenSky extends goals.Goal {
  private readonly seen = new Map<string, boolean>();
  /**
   * `aim`: a known open-sky cell (the end of a planned route). The heuristic is then the distance to it, which A*
   * resolves fast and steadily. Without it ("any open sky"), the walking search seen live never completed: the
   * executor followed ever-changing partial paths and bobbed between a ledge and the water for 70 s.
   */
  constructor(private readonly at: LookAt, private readonly surfaceY: number, private readonly aim: Point | null = null) {
    super();
  }
  heuristic(node: Move): number {
    if (this.aim) return Math.hypot(this.aim.x - node.x, this.aim.y - node.y, this.aim.z - node.z);
    return Math.max(0, this.surfaceY - node.y);
  }
  isEnd(node: Move): boolean {
    const x = Math.floor(node.x);
    const y = Math.floor(node.y);
    const z = Math.floor(node.z);
    const key = `${x},${y},${z}`;
    let open = this.seen.get(key);
    if (open === undefined) {
      open = skyAbove(this.at, x, y, z);
      this.seen.set(key, open);
    }
    return open;
  }
}

export type RouteStatus = "success" | "partial" | "timeout" | "noPath";

export interface RouteResult {
  status: RouteStatus;
  path: Array<Point & { toBreak?: Point[] }>;
  timeMs: number;
}

/**
 * Plan a path with the bot's current movement rules without moving. The search runs in ~40 ms slices with the event
 * loop free in between, like pathfinder's own planning, so physics and chat carry on; at most `timeoutMs` in all.
 */
export async function planPath(bot: BotWithPathfinder, goal: Goal, timeoutMs: number): Promise<RouteResult> {
  const started = Date.now();
  const gen = bot.pathfinder.getPathFromTo(bot.pathfinder.movements, bot.entity.position, goal, { timeout: timeoutMs });
  let result: { status: string; path: RouteResult["path"] } | null = null;
  for (let step = gen.next(); !step.done; step = gen.next()) {
    result = step.value.result as unknown as { status: string; path: RouteResult["path"] };
    if (result.status !== "partial") break;
    await new Promise((r) => setImmediate(r));
  }
  const status = (result?.status ?? "noPath") as RouteStatus;
  return { status, path: result?.path ?? [], timeMs: Date.now() - started };
}

export interface RouteLeg { direction: string; blocks: number; rise: number }

export interface RouteSummary {
  /** Steps along the path (about one block each). */
  steps: number;
  end: Point;
  rise: number;
  legs: RouteLeg[];
  /** Blocks the path digs through, by name, most first. */
  digs: Array<{ name: string; count: number }>;
  waterSteps: number;
}

/** Describe a path: its direction legs (sampled every few steps), climb, digging and swimming. Pure. */
export function summarizeRoute(at: LookAt, from: Point, path: RouteResult["path"]): RouteSummary {
  const start = { x: Math.floor(from.x), y: Math.floor(from.y), z: Math.floor(from.z) };
  const cells = path.map((p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }));
  const end = cells.length ? cells[cells.length - 1]! : start;

  const legs: RouteLeg[] = [];
  let prev = start;
  for (let i = 0; i < cells.length; i += LEG_SAMPLE) {
    const next = cells[Math.min(i + LEG_SAMPLE, cells.length) - 1]!;
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const blocks = Math.hypot(dx, dz);
    const direction = blocks < 0.5 ? (next.y >= prev.y ? "up" : "down") : compassOf(dx, dz);
    const last = legs[legs.length - 1];
    if (last && last.direction === direction) {
      last.blocks += blocks;
      last.rise += next.y - prev.y;
    } else {
      legs.push({ direction, blocks, rise: next.y - prev.y });
    }
    prev = next;
  }
  for (const l of legs) l.blocks = Math.max(1, Math.round(l.blocks));

  const dug = new Map<string, number>();
  let waterSteps = 0;
  for (const p of path) {
    for (const b of p.toBreak ?? []) {
      const name = at(new Vec3(b.x, b.y, b.z))?.name ?? "block";
      dug.set(name, (dug.get(name) ?? 0) + 1);
    }
    if (at(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))?.name === "water") waterSteps += 1;
  }
  const digs = [...dug.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
  return { steps: path.length, end, rise: end.y - start.y, legs, digs, waterSteps };
}

const signed = (n: number): string => `${n >= 0 ? "+" : ""}${n}`;

function describeLegs(legs: RouteLeg[]): string {
  const shown = legs.length > MAX_LEGS ? legs.slice(0, MAX_LEGS - 1) : legs;
  const parts = shown.map((l) => {
    if (l.direction === "up" || l.direction === "down") return `${l.direction} ${Math.abs(l.rise)}`;
    const climb = Math.abs(l.rise) >= 2 ? ` (${l.rise > 0 ? "up" : "down"} ${Math.abs(l.rise)})` : "";
    return `${l.direction} ${l.blocks}${climb}`;
  });
  if (legs.length > MAX_LEGS) {
    const rest = legs.slice(MAX_LEGS - 1).reduce((n, l) => n + l.blocks, 0);
    parts.push(`then ~${rest} more blocks winding on`);
  }
  return parts.join(", ");
}

/** One paragraph for the model: whether a route exists, how long, which way, what it digs or swims. */
export function formatRoute(label: string, r: RouteResult, s: RouteSummary, target: Point | null): string {
  const end = `${s.end.x} ${s.end.y} ${s.end.z}`;
  if (r.status === "noPath") {
    return `no route to ${label}: nothing walkable gets there (the pathfinder never places blocks, and digs only soft natural blocks, or rock with a good enough tool).`;
  }
  if (s.steps === 0) return `already at ${label}.`;
  const extras: string[] = [];
  if (s.digs.length) {
    const n = s.digs.reduce((a, d) => a + d.count, 0);
    extras.push(`digs through ${n} (${s.digs.slice(0, 3).map((d) => `${d.name}${d.count > 1 ? ` x${d.count}` : ""}`).join(", ")})`);
  }
  if (s.waterSteps) extras.push(`${s.waterSteps} steps in water`);
  const extra = extras.length ? `; ${extras.join("; ")}` : "";
  const way = describeLegs(s.legs);
  if (r.status === "success") {
    return `route to ${label}: about ${s.steps} blocks, ends at ${end} (${signed(s.rise)} high)${extra}. Way: ${way}.`;
  }
  const short = target ? `, ${Math.round(Math.hypot(target.x - s.end.x, target.y - s.end.y, target.z - s.end.z))} blocks short` : "";
  return `no complete route to ${label} found in ${Math.round(r.timeMs / 1000)}s; the best gets to ${end}${short}${extra}. Way so far: ${way}.`;
}

/** A point on a planned route to walk to, and how many route steps lead to it from the previous one. */
export interface WalkLeg { x: number; y: number; z: number; steps: number; last: boolean }

/**
 * Split a planned route into legs of about `legSteps` steps, each ending on a route node (block coordinates). Walking
 * a long route as one goal fails in mineflayer-pathfinder: while a long search is still running, its executor trims
 * the path to the bot every tick, so its "reached a node" timer never refreshes and it resets the path as stuck every
 * 3.5 s, restarting the search from scratch (seen live: a 7 s search never finished in 5 minutes). A leg is a short
 * search to a point the full plan already showed is reachable. Pure.
 */
export function routeLegs(path: ReadonlyArray<Point>, legSteps: number): WalkLeg[] {
  const legs: WalkLeg[] = [];
  let prev = -1;
  for (let i = legSteps - 1; i < path.length; i += legSteps) {
    legs.push(legAt(path, i, i - prev, i === path.length - 1));
    prev = i;
  }
  if (prev !== path.length - 1 && path.length > 0) legs.push(legAt(path, path.length - 1, path.length - 1 - prev, true));
  return legs;
}

function legAt(path: ReadonlyArray<Point>, i: number, steps: number, last: boolean): WalkLeg {
  const n = path[i]!;
  return { x: Math.floor(n.x), y: Math.floor(n.y), z: Math.floor(n.z), steps, last };
}
