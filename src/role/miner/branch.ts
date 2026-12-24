/**
 * The miner's tunnels (pure): stairs down from an entrance, a main tunnel, and branches off it on both sides. What has
 * been dug is kept as a list of waypoints, so the next trip carries on where the last one stopped and the way home is
 * always known.
 */
import type { P3 } from "../types.js";

export interface Dir {
  dx: number;
  dz: number;
}

/** Two blocks of rock between neighbouring branches: both walls of every tunnel show new rock. */
export const BRANCH_GAP = 3;
export const BRANCH_LEN = 24;
/** Then the main tunnel turns: further out the walk home gets long. */
export const MAIN_LEN = 96;
/** Feet level for iron, and with an iron pickaxe for diamonds: just above most of the lava. */
export const IRON_Y = 16;
export const DIAMOND_Y = -53;
/** Rock wanted over the first tunnel, however low the entrance is. */
const MIN_DROP = 10;
/** Stairs that get stuck this far down still make a usable mine. */
const ENOUGH_DROP = 20;
/** A waypoint every so many blocks. */
export const TRAIL_STEP = 8;

/** A straight piece of main tunnel. `sides`: branches finished at the current spot; `len`: how far the next one is dug. */
export interface Leg {
  from: P3;
  dir: Dir;
  along: number;
  sides: number;
  len: number;
  /** Ways to go when it can't even start in `dir`. */
  rest: Dir[];
}

/** One level of the mine. */
export interface Gallery {
  /** Waypoints (feet) from the entrance to where the leg starts, or to the foot of unfinished stairs. */
  path: P3[];
  /** The way the stairs run. */
  dir: Dir;
  /** Stair steps since the last waypoint. */
  since: number;
  leg: Leg | null;
  /** Nowhere left to dig here. */
  spent: boolean;
}

export interface Mine {
  entrance: P3;
  level: number;
  levels: Record<string, Gallery>;
}

export type Task = { kind: "stairs"; dir: Dir } | { kind: "main"; dir: Dir } | { kind: "branch"; dir: Dir } | { kind: "spent" };

export const left = (d: Dir): Dir => ({ dx: 0 + d.dz, dz: 0 - d.dx });
export const right = (d: Dir): Dir => ({ dx: 0 - d.dz, dz: 0 + d.dx });
const go = (p: P3, d: Dir, n: number): P3 => ({ x: p.x + d.dx * n, y: p.y, z: p.z + d.dz * n });

/** The straight line away from `from`, so that no tunnel starts out under the home. */
export function awayFrom(from: P3, at: P3): Dir {
  const x = at.x - from.x;
  const z = at.z - from.z;
  return Math.abs(x) >= Math.abs(z) ? { dx: x < 0 ? -1 : 1, dz: 0 } : { dx: 0, dz: z < 0 ? -1 : 1 };
}

export const wantedLevel = (entrance: P3, ironPick: boolean): number => Math.min(ironPick ? DIAMOND_Y : IRON_Y, entrance.y - MIN_DROP);

const newLeg = (from: P3, [dir, ...rest]: Dir[]): Leg => ({ from: { ...from }, dir: dir!, along: 0, sides: 0, len: 0, rest });

export function openMine(entrance: P3, dir: Dir, ironPick: boolean): Mine {
  const level = wantedLevel(entrance, ironPick);
  return { entrance: { ...entrance }, level, levels: { [level]: { path: [{ ...entrance }], dir, since: 0, leg: null, spent: false } } };
}

export const gallery = (m: Mine): Gallery => m.levels[m.level]!;

/** Go and dig at another level: the tunnels there if there are any, else on from the ones it has. */
export function switchLevel(m: Mine, want: number): void {
  if (want === m.level) return;
  if (!m.levels[want]) {
    const g = gallery(m);
    const all = trail(m);
    if (want < m.level) {
      if (!g.leg) {
        // still on the stairs: just keep going down
        m.levels[want] = g;
        delete m.levels[m.level];
      } else {
        const l = g.leg;
        m.levels[want] = { path: [...g.path, ...main(l)], dir: l.dir, since: 0, leg: null, spent: false };
      }
    } else {
      // the old stairs came past that level
      const i = all.findIndex((p) => p.y <= want + TRAIL_STEP / 2);
      if (i <= 0) return;
      const path = all.slice(0, i + 1);
      m.levels[want] = { path, dir: g.dir, since: 0, leg: newLeg(path.at(-1)!, [left(g.dir), right(g.dir)]), spent: false };
    }
  }
  m.level = want;
}

const branchDir = (l: Leg): Dir => (l.sides === 0 ? left(l.dir) : right(l.dir));
const branchDue = (l: Leg): boolean => l.along > 0 && l.along % BRANCH_GAP === 0 && l.sides < 2;

export function nextTask(m: Mine): Task {
  const g = gallery(m);
  if (g.spent) return { kind: "spent" };
  if (!g.leg) return { kind: "stairs", dir: g.dir };
  return branchDue(g.leg) ? { kind: "branch", dir: branchDir(g.leg) } : { kind: "main", dir: g.leg.dir };
}

/** The lowest step of unfinished stairs. */
function stairFoot(g: Gallery): P3 {
  const last = g.path.at(-1)!;
  return { x: last.x + g.dir.dx * g.since, y: last.y - g.since, z: last.z + g.dir.dz * g.since };
}

/** Where to stand for the next step. */
export function face(m: Mine): P3 {
  const g = gallery(m);
  if (!g.leg) return stairFoot(g);
  const at = go(g.leg.from, g.leg.dir, g.leg.along);
  return branchDue(g.leg) ? go(at, branchDir(g.leg), g.leg.len) : at;
}

/** Points along the main tunnel, without its start. */
function main(l: Leg): P3[] {
  const out: P3[] = [];
  for (let k = TRAIL_STEP; k < l.along; k += TRAIL_STEP) out.push(go(l.from, l.dir, k));
  if (l.along > 0) out.push(go(l.from, l.dir, l.along));
  return out;
}

/** The whole way from the entrance to the face; every point can be seen from the one before it. */
export function trail(m: Mine): P3[] {
  const g = gallery(m);
  const out = [...g.path];
  if (!g.leg) {
    if (g.since > 0) out.push(stairFoot(g));
    return out;
  }
  out.push(...main(g.leg));
  if (!branchDue(g.leg)) return out;
  const at = go(g.leg.from, g.leg.dir, g.leg.along);
  for (let k = TRAIL_STEP; k < g.leg.len; k += TRAIL_STEP) out.push(go(at, branchDir(g.leg), k));
  if (g.leg.len > 0) out.push(face(m));
  return out;
}

/** The blocks the way home rests on: taking one of these out would cut it off. `feet` = where the bot stands, when that is one straight line on from the end of it. */
export function floors(m: Mine, feet?: P3): Set<string> {
  const out = new Set<string>();
  const way = feet ? [...trail(m), feet] : trail(m);
  for (let i = 0; i < way.length; i++) {
    const [a, b] = [way[Math.max(0, i - 1)]!, way[i]!];
    const n = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z));
    for (let k = 0; k <= n; k++) {
      const f = n === 0 ? 0 : k / n;
      out.add(`${Math.round(a.x + (b.x - a.x) * f)},${Math.round(a.y + (b.y - a.y) * f) - 1},${Math.round(a.z + (b.z - a.z) * f)}`);
    }
  }
  return out;
}

/** One step was dug and taken; the bot now stands at `at`, having gone `dir`. */
export function stepped(m: Mine, task: Task, at: P3, dir: Dir): void {
  const g = gallery(m);
  if (task.kind === "stairs") {
    if (dir.dx !== g.dir.dx || dir.dz !== g.dir.dz) {
      // a corner is always a waypoint: one step back, one up
      const corner = { x: at.x - dir.dx, y: at.y + 1, z: at.z - dir.dz };
      const last = g.path.at(-1)!;
      if (last.x !== corner.x || last.y !== corner.y || last.z !== corner.z) g.path.push(corner);
      g.dir = dir;
      g.since = 0;
    }
    const bottom = at.y <= m.level;
    g.since++;
    const due = stairFoot(g);
    // it slid or fell a block: the trail goes by where it really is
    const off = due.x !== at.x || due.y !== at.y || due.z !== at.z;
    if (g.since >= TRAIL_STEP || bottom || off) {
      g.path.push({ ...at });
      g.since = 0;
    }
    if (bottom) g.leg = newLeg(at, [dir, left(dir), right(dir)]);
    return;
  }
  const l = g.leg;
  if (!l) return;
  if (task.kind === "branch") {
    if (++l.len >= BRANCH_LEN) endBranch(l);
  } else if (task.kind === "main") {
    l.along++;
    l.sides = 0;
    l.len = 0;
    if (l.along >= MAIN_LEN) turn(g, l);
  }
}

/** It can't go on that way (water, lava, a cave, somebody's building); `at` = where it stands. */
export function blocked(m: Mine, task: Task, at: P3): void {
  const g = gallery(m);
  if (task.kind === "stairs") {
    if (m.entrance.y - at.y < ENOUGH_DROP) {
      g.spent = true;
      return;
    }
    // deep enough to be worth something: dig along from here
    const last = g.path.at(-1)!;
    if (last.x !== at.x || last.y !== at.y || last.z !== at.z) g.path.push({ ...at });
    g.leg = newLeg(at, [g.dir, left(g.dir), right(g.dir)]);
  } else if (g.leg && task.kind === "branch") endBranch(g.leg);
  else if (g.leg) turn(g, g.leg);
}

function endBranch(l: Leg): void {
  l.sides++;
  l.len = 0;
}

function turn(g: Gallery, l: Leg): void {
  if (l.along === 0) {
    if (l.rest.length === 0) g.spent = true;
    else g.leg = newLeg(l.from, l.rest);
    return;
  }
  g.path.push(...main(l));
  g.leg = newLeg(go(l.from, l.dir, l.along), [left(l.dir), right(l.dir)]);
}

// ── ore ───────────────────────────────────────────────────────────────────

const ORE = /(_ore|^ancient_debris|^raw_(iron|copper|gold)_block)$/;
export const isOre = (name: string | null): boolean => name !== null && ORE.test(name);
const VEIN_MAX = 24;
/** Not further into the rock than this from where it stands. */
const VEIN_REACH = 6;

/**
 * Ore a player standing in the tunnel at `feet` would see in its walls, floor and ceiling, and the vein behind it.
 * Ore elsewhere in the rock is known to the client but not used: that would be x-ray. Nothing below the floor: a pit two
 * deep is one it can't jump out of.
 */
export function visibleVein(nameAt: (x: number, y: number, z: number) => string | null, feet: P3, may: (p: P3, name: string) => boolean): P3[] {
  const out: P3[] = [];
  const seen = new Set<string>();
  const queue: P3[] = [];
  const look = (x: number, y: number, z: number): void => {
    const key = `${x},${y},${z}`;
    if (seen.has(key) || out.length >= VEIN_MAX) return;
    seen.add(key);
    const name = nameAt(x, y, z);
    if (!isOre(name) || y < feet.y - 1 || Math.max(Math.abs(x - feet.x), Math.abs(y - feet.y), Math.abs(z - feet.z)) > VEIN_REACH || !may({ x, y, z }, name!)) return;
    out.push({ x, y, z });
    queue.push({ x, y, z });
  };
  look(feet.x, feet.y - 1, feet.z);
  look(feet.x, feet.y + 2, feet.z);
  for (const y of [feet.y, feet.y + 1]) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) look(feet.x + dx, y, feet.z + dz);
  for (let p = queue.shift(); p; p = queue.shift()) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) look(p.x + dx, p.y + dy, p.z + dz);
  return out;
}

/** The waypoint nearest to `p`, and how far off it is. */
/** At the depth of the trail and no further off it than a branch is long: in a branch that is finished, or that this level's way doesn't know. */
export function besideTrail(way: readonly P3[], p: P3): P3 | null {
  const { i } = nearestPoint(way, p);
  const q = way[i];
  return q && i > 0 && Math.abs(q.y - p.y) <= 2 && Math.hypot(q.x - p.x, q.z - p.z) <= BRANCH_LEN + 2 ? q : null;
}

export function nearestPoint(way: readonly P3[], p: P3): { i: number; dist: number } {
  let best = { i: -1, dist: Infinity };
  way.forEach((q, i) => {
    const dist = Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z);
    if (dist <= best.dist) best = { i, dist };
  });
  return best;
}
