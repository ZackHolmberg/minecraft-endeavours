/** Where to stroll to (pure over a block reader): a random natural spot near the group, never inside or on a build. */
import { Vec3 } from "vec3";
import { isCraftedBlockName, isNaturalTerrain } from "../skills/structure-guard.js";
import type { P3 } from "./types.js";

export interface WanderBlock {
  name: string;
  boundingBox?: string;
}
export type WanderAt = (p: Vec3) => WanderBlock | null;

export const WANDER_MIN = 5;
/** Leaves slack inside the soft radius: the group moves too. */
export const WANDER_MAX = 20;
/** A shorter stroll than this isn't worth the walk. */
const MIN_WALK = 5;
const TRIES = 24;
/** How far above / below the group's height to look for ground (they may be up on a roof or a hill). */
const Y_UP = 6;
const Y_DOWN = 12;
const BUILD_CLEARANCE = 2;

/** Open to stand in: no body collision and not a liquid. */
const clear = (b: WanderBlock | null): boolean => !!b && b.boundingBox !== "block" && !/water|lava|kelp|seagrass|bubble_column|fire|cactus|sweet_berry_bush|powder_snow|cobweb/.test(b.name);

/** Feet cell of a natural standing spot in this column, nearest to height `y`; null when there is none. */
export function groundIn(at: WanderAt, x: number, y: number, z: number): Vec3 | null {
  for (let i = 0; i <= Y_DOWN * 2; i++) {
    const dy = i % 2 === 0 ? i / 2 : -(i + 1) / 2;
    if (dy > Y_UP) continue;
    const feet = new Vec3(x, y + dy, z);
    const floor = at(feet.offset(0, -1, 0));
    if (!floor || floor.boundingBox !== "block" || !isNaturalTerrain(floor.name) || floor.name.endsWith("_leaves")) continue;
    if (clear(at(feet)) && clear(at(feet.offset(0, 1, 0)))) return feet;
  }
  return null;
}

/** Any crafted block close by means someone's house, yard or path: not a place to idle in. */
function nearBuild(at: WanderAt, feet: Vec3): boolean {
  for (let dx = -BUILD_CLEARANCE; dx <= BUILD_CLEARANCE; dx++)
    for (let dy = -1; dy <= 2; dy++)
      for (let dz = -BUILD_CLEARANCE; dz <= BUILD_CLEARANCE; dz++) {
        const n = at(feet.offset(dx, dy, dz))?.name;
        if (n && (isCraftedBlockName(n) || n === "farmland" || n === "dirt_path")) return true;
      }
  return false;
}

/** Drowned come out of (and throw from) any stretch of water at night. */
const WATER_CLEARANCE = 10;
/** Strolls at night stay this close to the group. */
export const NIGHT_WANDER_MAX = 10;

function nearWater(at: WanderAt, feet: Vec3): boolean {
  for (let dx = -WATER_CLEARANCE; dx <= WATER_CLEARANCE; dx += 2)
    for (let dz = -WATER_CLEARANCE; dz <= WATER_CLEARANCE; dz += 2)
      for (let dy = -4; dy <= 0; dy++) if (at(feet.offset(dx, dy, dz))?.name === "water") return true;
  return false;
}

export function pickWanderSpot(at: WanderAt, self: P3, centre: P3, rand: () => number = Math.random, night = false): Vec3 | null {
  for (let i = 0; i < TRIES; i++) {
    const a = rand() * 2 * Math.PI;
    const r = WANDER_MIN + rand() * ((night ? NIGHT_WANDER_MAX : WANDER_MAX) - WANDER_MIN);
    const x = Math.floor(centre.x + Math.cos(a) * r);
    const z = Math.floor(centre.z + Math.sin(a) * r);
    if (Math.hypot(x - self.x, z - self.z) < MIN_WALK) continue;
    const feet = groundIn(at, x, Math.floor(centre.y), z);
    if (feet && !nearBuild(at, feet) && !(night && nearWater(at, feet))) return feet;
  }
  return null;
}
