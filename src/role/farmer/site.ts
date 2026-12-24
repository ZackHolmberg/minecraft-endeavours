/** Where to farm (pure): scores every place the plot could go on the land around the bot. */
import { isTillable, type Column } from "../../build/site.js";
import type { P3 } from "../types.js";
import { PLOT_SIZES, type Plot, type PlotSize } from "./layout.js";

/** Water wets this far, diagonals included. */
const WETS = 4;
/** Cells one block too high or too low that it is willing to level. */
const MAX_UNEVEN = 10;
/** Nothing built this close to the field. */
export const BUILD_GAP = 3;
/** A house within this distance of the field is home. */
export const HOME_RADIUS = 35;
/** Good enough to stop looking. */
export const GOOD_SCORE = 60;
/** How far from the named spot the field may end up. */
export const NAMED_RADIUS = 8;

export interface SiteInput {
  column: (x: number, z: number) => Column | null;
  /** Searched around here, this far out. */
  centre: P3;
  radius: number;
  /** Anything crafted, or another field, at (x, z)? */
  taken: (x: number, z: number) => boolean;
  /** Houses with a bed, and remembered homes. */
  homes: readonly P3[];
  /** It has, or can fill, a bucket: water needn't be there already. */
  bucket: boolean;
  /** A player named the spot: only near it, and the best there is will do. */
  named?: boolean;
}

export type SiteResult = { ok: true; plot: Plot; score: number } | { ok: false; reason: string };

/** Beyond this, fetching a bucket of water is a trek. */
const WATER_FAR = 32;

export function chooseSite(inp: SiteInput): SiteResult {
  const lakes: Array<{ x: number; z: number }> = [];
  for (let dx = -inp.radius; dx <= inp.radius; dx += 4)
    for (let dz = -inp.radius; dz <= inp.radius; dz += 4) {
      const p = { x: Math.floor(inp.centre.x) + dx, z: Math.floor(inp.centre.z) + dz };
      if (inp.column(p.x, p.z)?.kind === "water") lakes.push(p);
    }
  const why: Record<string, number> = {};
  const say = (reason: string): null => {
    why[reason] = (why[reason] ?? 0) + 1;
    return null;
  };
  for (const size of PLOT_SIZES) {
    let best: { plot: Plot; score: number } | null = null;
    const step = inp.named ? 1 : 2;
    const half = Math.floor(size / 2);
    for (let dx = -inp.radius; dx <= inp.radius; dx += step) {
      for (let dz = -inp.radius; dz <= inp.radius; dz += step) {
        if (Math.hypot(dx, dz) > inp.radius) continue;
        const hit = scorePlot(inp, lakes, Math.floor(inp.centre.x) + dx - half, Math.floor(inp.centre.z) + dz - half, size, Math.hypot(dx, dz), say);
        if (hit && (!best || hit.score > best.score)) best = hit;
      }
    }
    // a smaller field only where a player insists on the place, or when nothing bigger is any good
    if (best && (inp.named || best.score >= GOOD_SCORE - (9 - size) * 3)) return { ok: true, ...best };
  }
  const top = Object.entries(why).sort((a, b) => b[1] - a[1])[0]?.[0];
  return { ok: false, reason: top ?? "no open ground" };
}

function scorePlot(inp: SiteInput, lakes: ReadonlyArray<{ x: number; z: number }>, x0: number, z0: number, size: PlotSize, dist: number, say: (r: string) => null): { plot: Plot; score: number } | null {
  const ground: number[] = [];
  const water: Array<{ x: number; z: number; y: number }> = [];
  for (let z = z0 - 1; z <= z0 + size; z++) {
    for (let x = x0; x < x0 + size; x++) {
      const c = inp.column(x, z);
      if (!c) return say("land that isn't loaded");
      if (c.kind === "bad") return say(/_(log|leaves|wood)$/.test(c.reason) ? "trees in the way" : "ground that can't be farmed");
      if (c.kind === "water") water.push({ x, z, y: c.y });
      else if (!isTillable(c.name) || c.name === "dirt_path") return say(`${c.name.replaceAll("_", " ")} that can't be farmed`);
      else ground.push(c.y);
    }
  }
  if (ground.length < size * size * 0.6) return say("too much water");
  const y = [...ground].sort((a, b) => a - b)[Math.floor(ground.length / 2)]!;
  if (ground.some((g) => Math.abs(g - y) > 1)) return say("ground that is too steep");
  const uneven = ground.filter((g) => g !== y).length;
  if (uneven > MAX_UNEVEN) return say("ground that is too uneven");
  if (water.some((w) => w.y !== y)) return say("water at the wrong height");
  for (let z = z0 - 1 - BUILD_GAP; z <= z0 + size + BUILD_GAP; z++)
    for (let x = x0 - BUILD_GAP; x < x0 + size + BUILD_GAP; x++) if (inp.taken(x, z)) return say("something built there");

  // is it watered by what is there already?
  const sources: Array<[number, number]> = [];
  for (let z = z0 - WETS; z < z0 + size + WETS; z++)
    for (let x = x0 - WETS; x < x0 + size + WETS; x++) {
      const c = inp.column(x, z);
      if (c?.kind === "water" && c.y === y) sources.push([x, z]);
    }
  let wet = sources.length > 0;
  for (let z = z0; wet && z < z0 + size; z++)
    for (let x = x0; wet && x < x0 + size; x++) wet = sources.some(([sx, sz]) => Math.max(Math.abs(sx - x), Math.abs(sz - z)) <= WETS);
  const mid = Math.floor(size / 2);
  if (!wet && inp.column(x0 + mid, z0 + mid)?.kind !== "ground") return say("water at the wrong place");

  const centre = { x: x0 + size / 2, z: z0 + size / 2 };
  const home = inp.homes.some((h) => Math.hypot(h.x - centre.x, h.z - centre.z) <= HOME_RADIUS);
  const fetch = Math.min(WATER_FAR, ...lakes.map((l) => Math.hypot(l.x - centre.x, l.z - centre.z))) * 0.25;
  const score = 100 - uneven * 3 - water.length - dist * (inp.named ? 4 : 0.35) + (home ? 15 : 0) - (wet ? 0 : (inp.bucket ? 3 : 12) + fetch);
  return { plot: { origin: { x: x0, y, z: z0 }, size, well: !wet }, score };
}
