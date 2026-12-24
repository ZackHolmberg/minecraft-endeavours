/**
 * Every number of the role perks (v2/ROLE_PERKS.md) in one place. The datapack is generated from the drop and health
 * numbers: after changing one, run `npm run perks:install` again.
 */
import type { RoleName } from "../role/types.js";

export const MAX_LEVEL = 10;

/** Chance of a second normal drop, per level of the role that is on. */
export const DROP_CHANCE_PER_LEVEL = 0.05;
/** Oak leaves drop an apple once in 200; this comes on top, per level. */
export const APPLE_CHANCE_PER_LEVEL = 0.005;

/** Survivalist: one health point (half a heart) for every this many levels gained. */
export const LEVELS_PER_HEALTH = 2;
export const BASE_HEALTH = 20;

/** XP from level L to L+1 is this times L. */
export const XP_STEP = 30;
/** A finished player request: per minute it took, and its limits. */
export const REQUEST_XP_PER_MIN = 2;
export const REQUEST_XP_MIN = 2;
export const REQUEST_XP_MAX = 20;
/** The role's own work, per minute with a player near. */
export const TEAM_XP_PER_MIN = 1;
export const TEAM_RADIUS = 64;

/** How a role is written in the `role_perk` trigger: code x 100 + level. */
export const ROLE_CODE: Readonly<Record<RoleName, number>> = { miner: 1, farmer: 2, survivalist: 3 };
export const TRIGGER = "role_perk";
/** Trigger value for "no role on". */
export const TRIGGER_OFF = 1;

/** Extra health points of a survivalist: none at levels 1-2, one at 3-4, ... four at 9-10. */
export function extraHealth(level: number): number {
  return Math.floor((Math.min(Math.max(level, 1), MAX_LEVEL) - 1) / LEVELS_PER_HEALTH);
}

export function dropChance(level: number): number {
  return Math.min(Math.max(level, 0), MAX_LEVEL) * DROP_CHANCE_PER_LEVEL;
}

export function triggerValue(role: RoleName | null, level: number): number {
  return role ? ROLE_CODE[role] * 100 + Math.min(Math.max(level, 1), MAX_LEVEL) : TRIGGER_OFF;
}
