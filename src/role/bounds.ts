/**
 * Where a role chore may dig (pure rules). A player asked for nothing here, so the role is stricter than a requested job:
 * inside the leash, away from anything somebody built, and no burrowing after ore it could only know of by x-ray.
 */
import { dist3 } from "./group.js";
import type { P3 } from "./types.js";

/** Horizontal clearance around a remembered base, bed or container. */
export const BASE_CLEARANCE = 16;
/** Clearance around building blocks in the world, in cells of {@link CELL}. */
export const CELL = 6;
const BUILD_MIN_BLOCKS = 3;
const NO_DIG_DY = 12;
/** Not under a player's feet. */
export const PLAYER_CLEARANCE = 4;
/** How far below the group, or below the ground when they stand high up, a surface chore may dig (stone under the topsoil, not a shaft). */
export const MAX_DEPTH = 10;

const key = (x: number, y: number, z: number): string => `${Math.floor(x / CELL)},${Math.floor(y / CELL)},${Math.floor(z / CELL)}`;

export interface BoundsInput {
  /** Current positions of the group, nearest first is not required. */
  members: () => readonly P3[];
  radius: number;
  /** Distance kept from each member's feet (default {@link PLAYER_CLEARANCE}; 0 when the "member" is the bot itself). */
  clearance?: number;
  /** Bases, beds, containers. */
  bases: readonly P3[];
  /** Building blocks found around the group (crafted blocks, not the bot's own stations). */
  built: readonly P3[];
  /** Is the group underground (then ore in the walls is what everybody is there for)? */
  underground: () => boolean;
  nameAt: (x: number, y: number, z: number) => string | null;
}

/** Not the ground when looking down a column from a tree or a roof. */
const ABOVE_GROUND = /^(air|short_grass|tall_grass|fern|large_fern|snow|vine|leaf_litter)$|_(leaves|log|wood|mushroom_block)$/;
const AIRY = /^(air|cave_air|void_air|water|torch|wall_torch|short_grass|tall_grass|snow|vine|glow_lichen)$/;
const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

/** Predicate for the planner's scan and `mineBlocks`: true = leave this block alone. */
export function boundsExclude(b: BoundsInput): (x: number, y: number, z: number) => boolean {
  const cells = new Map<string, number>();
  for (const p of b.built) cells.set(key(p.x, p.y, p.z), (cells.get(key(p.x, p.y, p.z)) ?? 0) + 1);
  const nearBuilt = (x: number, y: number, z: number): boolean => {
    if (cells.size === 0) return false;
    let n = 0;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          n += cells.get(key(x + dx * CELL, y + dy * CELL, z + dz * CELL)) ?? 0;
          if (n >= BUILD_MIN_BLOCKS) return true;
        }
    return false;
  };
  // Ground height per column, seen from the group's height; null when there is water or nothing below.
  const grounds = new Map<string, number | null>();
  const groundBelow = (x: number, z: number, from: number): number | null => {
    const k = `${x},${z},${from}`;
    const hit = grounds.get(k);
    if (hit !== undefined) return hit;
    let y = from;
    while (y > from - b.radius && ABOVE_GROUND.test(b.nameAt(x, y, z) ?? "")) y--;
    const name = b.nameAt(x, y, z);
    const g = y > from - b.radius && name !== null && !/water|lava/.test(name) ? y : null;
    grounds.set(k, g);
    return g;
  };
  return (x, y, z) => {
    const p = { x: x + 0.5, y, z: z + 0.5 };
    let near = Infinity;
    let nearY = y;
    for (const m of b.members()) {
      const d = dist3(m, p);
      if (d < near) {
        near = d;
        nearY = m.y;
      }
    }
    if (near > b.radius || near < (b.clearance ?? PLAYER_CLEARANCE)) return true;
    if (b.bases.some((c) => Math.hypot(c.x - x, c.z - z) < BASE_CLEARANCE && Math.abs(c.y - y) < NO_DIG_DY)) return true;
    if (nearBuilt(x, y, z)) return true;
    if (b.underground()) return false;
    if (y < nearY - MAX_DEPTH) {
      const ground = groundBelow(x, z, Math.floor(nearY));
      if (ground === null || y < ground - MAX_DEPTH) return true;
    }
    const name = b.nameAt(x, y, z);
    return name !== null && name.endsWith("_ore") && !SIDES.some(([dx, dy, dz]) => AIRY.test(b.nameAt(x + dx, y + dy, z + dz) ?? ""));
  };
}
