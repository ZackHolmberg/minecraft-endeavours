/** Putting things away in the role's own chests, and putting down blocks of its own at a sensible spot. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { ChoreRunContext } from "../../jobs/runner.js";
import type { StepResult } from "../../jobs/types.js";
import { itemCount, tracked } from "../../jobs/steps/util.js";
import { isContainerName } from "../../skills/containers.js";
import { depositManyToChest } from "../../skills/storage.js";
import { placeBlock } from "../../skills/world.js";
import type { ItemWorker, RoamOptions } from "../item-work.js";
import { fail, ok, sleepAbortable } from "../result.js";
import type { Drop } from "../tidy.js";
import type { P3 } from "../types.js";
import { groundIn } from "../wander.js";
import { stoppedFn, travelTo } from "./travel.js";

/** More chests than this in one place and the player should have a say. */
export const MAX_CHESTS = 6;
const PLACE_TRIES = 6;
const PLACED_MS = 1_500;

const v = (p: P3): Vec3 => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
export const nameAt = (bot: Bot, p: P3): string | null => bot.blockAt(v(p), false)?.name ?? null;

/** Open ground cells around `centre`, nearest first, between `min` and `max` blocks out. */
export function groundSpots(bot: Bot, centre: P3, min: number, max: number, avoid: (x: number, z: number) => boolean = () => false): Vec3[] {
  const out: Vec3[] = [];
  const at = (p: Vec3) => bot.blockAt(p, false);
  for (let dx = -max; dx <= max; dx++) {
    for (let dz = -max; dz <= max; dz++) {
      const d = Math.hypot(dx, dz);
      if (d < min || d > max) continue;
      const x = Math.floor(centre.x) + dx;
      const z = Math.floor(centre.z) + dz;
      if (avoid(x, z)) continue;
      const feet = groundIn(at, x, Math.floor(centre.y), z);
      if (feet && Math.abs(feet.y - centre.y) <= 4) out.push(feet);
    }
  }
  return out.sort((a, b) => a.distanceTo(v(centre)) - b.distanceTo(v(centre)));
}

/** Put `item` down on the first of `spots` that takes it. */
export async function placeAt(bot: Bot, item: string, spots: readonly P3[], ctx: ChoreRunContext): Promise<P3 | null> {
  const stopped = stoppedFn(bot, ctx);
  for (const p of spots.slice(0, PLACE_TRIES)) {
    if (stopped()) return null;
    const pos = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    await tracked(bot, "placeBlock", { type: item, position: pos }, (a) => placeBlock(bot, a));
    for (let t = 0; t < PLACED_MS; t += 100) {
      const n = nameAt(bot, pos);
      if (n === item || (item === "torch" && n === "wall_torch")) return pos;
      await sleepAbortable(100, ctx.signal);
    }
  }
  return null;
}

export interface StoreInput {
  /** What to put away, from the bag as it is now. */
  haul: () => Drop[];
  /** Chests it may use, first choice first. */
  chests: () => P3[];
  onChest: (p: P3) => void;
  /** A chest that isn't there any more. */
  onGone: (p: P3) => void;
  /** Where a new one may go. */
  spots: () => P3[];
  what: string;
  roam: RoamOptions;
}

/** Deposit into the first chest with room; make and place another when they are full. `inventory_full` = no room anywhere. */
export async function storeAway(bot: Bot, items: ItemWorker, inp: StoreInput, ctx: ChoreRunContext): Promise<StepResult> {
  const stopped = stoppedFn(bot, ctx);
  const full = new Set<string>();
  const key = (p: P3): string => `${p.x},${p.y},${p.z}`;
  let put = 0;
  let last = "";
  for (let round = 0; round < MAX_CHESTS * 2 && !stopped(); round++) {
    const haul = inp.haul();
    if (haul.length === 0) return ok(put > 0 ? `put ${put} items away` : "nothing to put away");
    const chest = inp.chests().find((c) => !full.has(key(c)));
    if (!chest) {
      if (inp.chests().length >= MAX_CHESTS) return fail("inventory_full", `all ${MAX_CHESTS} chests at ${inp.what} are full`);
      if (itemCount(bot, "chest") === 0) {
        const made = await items.roam([{ item: "chest", count: 1 }], ctx, { ...inp.roam, explore: "surface" });
        if (!made.ok) return made;
      }
      const spots = inp.spots();
      if (spots.length === 0) return fail("no_site", `no room for a chest at ${inp.what}`);
      const near = await travelTo(bot, spots[0]!, 3, inp.what, ctx);
      if (!near.ok) return near;
      const at = await placeAt(bot, "chest", spots, ctx);
      if (!at) return fail(stopped() ? "cancelled" : "internal", stopped() ? "stopped" : "couldn't put a chest down");
      inp.onChest(at);
      continue;
    }
    const walk = await travelTo(bot, chest, 3, `the chest at ${inp.what}`, ctx);
    if (!walk.ok) return walk;
    const name = nameAt(bot, chest);
    if (name !== null && !isContainerName(name)) {
      inp.onGone(chest);
      continue;
    }
    const before = haul.reduce((n, d) => n + d.count, 0);
    const r = await tracked(bot, "depositManyToChest", { items: haul, pos: chest }, (a) => depositManyToChest(bot, a));
    await sleepAbortable(300, ctx.signal);
    put += Math.max(0, before - inp.haul().reduce((n, d) => n + d.count, 0));
    if (r.ok) continue; // the loop looks again: nothing left, or something that fell in meanwhile
    last = r.message;
    full.add(key(chest));
  }
  return stopped() ? fail("cancelled", "stopped") : fail("internal", last || "couldn't put everything away");
}
