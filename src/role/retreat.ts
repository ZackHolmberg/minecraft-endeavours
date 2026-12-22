/** Where to run to (pure over a block reader): dry ground away from every mob around, out of sight of the worst one if possible. */
import { Vec3 } from "vec3";
import { dist3 } from "./group.js";
import type { P3 } from "./types.js";
import { groundIn, type WanderAt } from "./wander.js";

const DIRECTIONS = 16;
const DISTANCES = [10, 14, 18] as const;
/** Further from a mob than this is as good as it gets. */
const FAR = 24;
/** Being out of sight is worth this many blocks of distance. */
const HIDDEN_BONUS = 6;
/** Each block further from the nearest player costs this much: running is no reason to lose the group. */
const FRIEND_WEIGHT = 0.25;

/**
 * `from` is the mob being run from, `others` every other hostile around. Null when no direction leads to safer ground.
 * `visible(a, b)`: nothing solid between two standing spots.
 */
export function pickRetreat(at: WanderAt, self: P3, from: P3, others: readonly P3[], friends: readonly P3[], visible: (a: P3, b: P3) => boolean): Vec3 | null {
  const threats = [from, ...others];
  const now = dist3(self, from);
  let best: { spot: Vec3; score: number } | null = null;
  for (let i = 0; i < DIRECTIONS; i++) {
    const a = (i / DIRECTIONS) * 2 * Math.PI;
    const [cx, cz] = [Math.cos(a), Math.sin(a)];
    // not past the mob: the first steps must not lead closer to it
    if (dist3({ x: self.x + cx * 3, y: self.y, z: self.z + cz * 3 }, from) < now) continue;
    for (const r of DISTANCES) {
      const spot = groundIn(at, Math.floor(self.x + cx * r), Math.floor(self.y), Math.floor(self.z + cz * r));
      if (!spot) continue;
      const clear = Math.min(...threats.map((t) => dist3(t, spot)));
      if (dist3(from, spot) <= now) continue;
      const friend = friends.length ? Math.min(...friends.map((f) => dist3(f, spot))) : 0;
      const score = Math.min(FAR, clear) + (visible(from, spot) ? 0 : HIDDEN_BONUS) - friend * FRIEND_WEIGHT;
      if (!best || score > best.score) best = { spot, score };
    }
  }
  return best?.spot ?? null;
}
