/** Is somebody inside a building, and where can the bot stand in there with them (pure over a block reader). */
import { Vec3 } from "vec3";
import type { P3 } from "./types.js";

export interface RoomBlock {
  name: string;
  boundingBox?: string;
}
export type RoomAt = (p: Vec3) => RoomBlock | null;

/** How far to flood a room from the person in it. */
const ROOM_RADIUS = 5;
const ROOF_HEIGHT = 10;
/** Share of the reachable floor that must have a roof: a doorway or a missing wall lets some of the outside in. */
const ROOFED_SHARE = 0.7;
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

const solid = (b: RoomBlock | null): boolean => b?.boundingBox === "block";
const isDoor = (b: RoomBlock | null): boolean => !!b && /_(door|fence_gate)$/.test(b.name);
/** Room to stand in: doors end a room even when open. */
const free = (b: RoomBlock | null): boolean => !!b && !solid(b) && !isDoor(b) && !/water|lava|fire/.test(b.name);

function roofed(at: RoomAt, p: Vec3): boolean {
  for (let dy = 2; dy <= ROOF_HEIGHT; dy++) {
    const b = at(p.offset(0, dy, 0));
    if (solid(b) && !b!.name.endsWith("_leaves")) return true;
  }
  return false;
}

/** Floor cells connected to `p` on its level, nearest first. */
export function roomAround(at: RoomAt, p: P3): Vec3[] {
  const start = new Vec3(Math.floor(p.x), Math.floor(p.y + 0.2), Math.floor(p.z));
  const seen = new Set([`${start.x},${start.z}`]);
  const cells = [start];
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]!;
    for (const [dx, dz] of SIDES) {
      const n = c.offset(dx, 0, dz);
      const key = `${n.x},${n.z}`;
      if (seen.has(key) || Math.abs(n.x - start.x) > ROOM_RADIUS || Math.abs(n.z - start.z) > ROOM_RADIUS) continue;
      seen.add(key);
      if (free(at(n)) && free(at(n.offset(0, 1, 0)))) cells.push(n);
    }
  }
  return cells;
}

/** Under a roof with walls about: a tree, an awning or a bridge overhead doesn't count. */
export function isIndoors(at: RoomAt, p: P3): boolean {
  const cells = roomAround(at, p);
  if (!roofed(at, cells[0]!)) return false;
  return cells.filter((c) => roofed(at, c)).length >= cells.length * ROOFED_SHARE;
}

/** A place in the same room: not on top of anyone, not in the doorway. */
export function roomSpot(at: RoomAt, member: P3, others: readonly P3[]): Vec3 | null {
  let best: { c: Vec3; s: number } | null = null;
  for (const c of roomAround(at, member)) {
    if (!roofed(at, c) || !solid(at(c.offset(0, -1, 0)))) continue;
    const gap = Math.min(...[member, ...others].map((o) => Math.hypot(c.x + 0.5 - o.x, c.z + 0.5 - o.z)));
    if (gap < 1) continue;
    const door = SIDES.some(([dx, dz]) => isDoor(at(c.offset(dx, 0, dz))));
    const s = Math.abs(gap - 2.5) + (door ? 5 : 0);
    if (!best || s < best.s) best = { c, s };
  }
  return best?.c ?? null;
}
