/**
 * Group anchor and leash (pure). The role stays with "the group": the largest cluster of humans in view. With nobody in
 * view it remembers where they were last seen, so the bot can go and look for them.
 */
import type { P3, SeenPlayer } from "./types.js";

/** Two players this close (blocks, 3D) belong to the same cluster (single linkage). */
export const CLUSTER_LINK = 24;
/** Chores happen within this distance of the group; an idle bot further out walks back. */
export const SOFT_RADIUS = 32;
/** Beyond this a running chore is dropped and the bot returns. */
export const HARD_RADIUS = 56;
/** A last-seen position older than this says nothing about where the group is now. */
export const SEEN_TTL_MS = 10 * 60_000;

export const dist3 = (a: P3, b: P3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export function clusterPlayers(players: readonly SeenPlayer[], link = CLUSTER_LINK): SeenPlayer[][] {
  const left = new Set(players);
  const out: SeenPlayer[][] = [];
  for (const seed of players) {
    if (!left.delete(seed)) continue;
    const group = [seed];
    for (let i = 0; i < group.length; i++) {
      for (const p of left) {
        if (dist3(group[i]!.pos, p.pos) > link) continue;
        left.delete(p);
        group.push(p);
      }
    }
    out.push(group);
  }
  return out;
}

export function centroid(players: readonly SeenPlayer[]): P3 {
  const n = Math.max(1, players.length);
  const s = players.reduce((a, p) => ({ x: a.x + p.pos.x, y: a.y + p.pos.y, z: a.z + p.pos.z }), { x: 0, y: 0, z: 0 });
  return { x: s.x / n, y: s.y / n, z: s.z / n };
}

export type Anchor =
  /** The group is in view. */
  | { kind: "group"; members: SeenPlayer[]; centre: P3 }
  /** Nobody in view, but someone who is still online was here recently. */
  | { kind: "lost"; name: string; lastSeen: P3; since: number }
  /** Nobody to be with. */
  | { kind: "none" }
  /** A role that is tied to a place instead of to people (its farm, its home). It keeps its own distance. */
  | { kind: "site"; at: P3 };

/**
 * Picks the anchor each tick. The biggest cluster wins; a tie goes to the conversation partner's cluster, then to the one
 * the bot was already with, so two equal groups don't make it run back and forth.
 */
export class GroupTracker {
  private seen = new Map<string, { pos: P3; at: number }>();
  private members = new Set<string>();
  private lostSince: number | null = null;

  update(now: number, visible: readonly SeenPlayer[], online: readonly string[], partner: string | null): Anchor {
    for (const p of visible) this.seen.set(p.name, { pos: { ...p.pos }, at: now });
    if (visible.length > 0) {
      this.lostSince = null;
      const score = (g: SeenPlayer[]): number =>
        g.length + (partner !== null && g.some((p) => p.name === partner) ? 0.5 : 0) + (g.some((p) => this.members.has(p.name)) ? 0.25 : 0);
      const best = clusterPlayers(visible).reduce((a, b) => (score(b) > score(a) ? b : a));
      this.members = new Set(best.map((p) => p.name));
      return { kind: "group", members: best, centre: centroid(best) };
    }
    const on = new Set(online);
    let pick: { name: string; pos: P3; rank: number } | null = null;
    for (const [name, s] of this.seen) {
      if (!on.has(name) || now - s.at > SEEN_TTL_MS) {
        this.seen.delete(name);
        continue;
      }
      // the most recent sighting, preferring someone from the group the bot was with
      const rank = s.at + (this.members.has(name) ? SEEN_TTL_MS : 0);
      if (!pick || rank > pick.rank) pick = { name, pos: s.pos, rank };
    }
    if (!pick) {
      this.lostSince = null;
      return { kind: "none" };
    }
    this.lostSince ??= now;
    return { kind: "lost", name: pick.name, lastSeen: { ...pick.pos }, since: this.lostSince };
  }
}

/** The group member nearest to `self`, and how far away they are. */
export function nearestMember(self: P3, members: readonly SeenPlayer[]): { player: SeenPlayer; dist: number } | null {
  let best: { player: SeenPlayer; dist: number } | null = null;
  for (const player of members) {
    const dist = dist3(self, player.pos);
    if (!best || dist < best.dist) best = { player, dist };
  }
  return best;
}

/**
 * How far the bot is from the group: to its nearest member (a spread-out group's centroid can be far from everyone).
 * Infinity when the group is out of view, 0 when there is no group to leave.
 */
export function leashDistance(self: P3, anchor: Anchor): number {
  if (anchor.kind === "none" || anchor.kind === "site") return 0;
  if (anchor.kind === "lost") return Infinity;
  return nearestMember(self, anchor.members)?.dist ?? 0;
}
