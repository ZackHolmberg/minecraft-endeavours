import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";

const { goals } = pathfinderPkg;
import { Vec3 } from "vec3";
import { getBotState } from "../state/index.js";
import { findHoverSpotNear, findStandSpotNear, flyLongTrip, flyTo, land } from "./flight.js";
import { isCreative } from "./game-mode.js";
import { resolveBlock } from "./item-naming.js";
import { navigate } from "./navigation.js";
import { ensureMovements, type BotWithPathfinder } from "./pathfinder-config.js";
import type { GoToTarget, SkillResult } from "./types.js";

const DEFAULT_REACH = 1;
/** Creative: targets at least this far above the feet are flown to first. */
const CREATIVE_FLY_FIRST_DY = 4;
/** Creative: a trip at least this far (horizontally) is flown over the terrain in hops, then finished on foot. */
export const CREATIVE_FLY_FAR = 48;
const SEARCH_RADIUS_FOR_BLOCK = 64;
const PATH_CHECK_TIMEOUT_MS = 5_000;
// 3 reads like a person tagging along; 2 has the bot stepping on heels and
// shoving into the player every time they stop.
const FOLLOW_DEFAULT_DIST = 3;
const FOLLOW_MAX_DIST = 16;
const FOLLOW_TICK_MS = 250;
// Glance at the followed player while idle, like a person waiting would.
const FOLLOW_LOOK_RANGE = 8;

export interface GoToParams {
  target: GoToTarget;
  /** Stop when within this many blocks of the target. Defaults to 1. */
  reach?: number;
}

export async function goTo(bot: Bot, { target, reach = DEFAULT_REACH }: GoToParams): Promise<SkillResult> {
  const pBot = bot as BotWithPathfinder;
  ensureMovements(pBot);

  const resolved = resolveTarget(bot, target);
  if (!resolved.ok) return { ok: false, message: resolved.message };

  const { destination, label } = resolved;
  const goal = new goals.GoalNear(destination.x, destination.y, destination.z, reach);

  // Creative: walking stays the default, but a target well above us ("come
  // up here" from a roof) is reached by flying, and flight is the fallback
  // when walking can't get there. Only along a verified-clear line.
  const creative = isCreative(bot);
  if (creative && Math.hypot(destination.x - bot.entity.position.x, destination.z - bot.entity.position.z) >= CREATIVE_FLY_FAR) {
    const trip = await flyLongTrip(bot, destination, label);
    if (trip.flew > 0) console.log(`[${bot.username}] goTo: flew ${trip.flew} blocks toward ${label}${trip.note ? ` (${trip.note})` : ""}`);
  }
  if (creative && destination.y - bot.entity.position.y >= CREATIVE_FLY_FIRST_DY) {
    const flown = await flyToStand(bot, destination, reach, label);
    if (flown.ok) return flown;
  }

  // Quick reachability probe. getPathTo's first compute slice is ~40ms, so
  // this only catches small enclosed search spaces (sealed room, island) —
  // long trips come back "partial" and are judged by navigate's watchdog.
  const path = pBot.pathfinder.getPathTo(pBot.pathfinder.movements, goal, PATH_CHECK_TIMEOUT_MS);
  if (path.status === "noPath") {
    const fail = { ok: false, message: `no path to ${label} at ${fmt(destination)}` };
    return creative ? flightFallback(bot, destination, reach, label, fail) : fail;
  }

  // No cancellation.begin() here: runSkill already resets the flag for a
  // top-level goTo, and goTo is also called *inside* pickUpNearby (and so
  // inside mineBlock / mineBlocks) — resetting here would wipe a stop meant
  // for the enclosing batch skill.
  const walked = await navigate(bot, goal, { label: `${label} at ${fmt(destination)}`, target: destination });
  if (walked.ok || !creative || (walked.state as { cancelled?: boolean } | undefined)?.cancelled) return walked;
  return flightFallback(bot, destination, reach, label, walked);
}

async function flightFallback(
  bot: Bot,
  destination: Vec3,
  reach: number,
  label: string,
  walkFailure: SkillResult,
): Promise<SkillResult> {
  const flown = await flyToStand(bot, destination, reach, label);
  if (flown.ok) return flown;
  return { ...walkFailure, message: `${walkFailure.message} (couldn't fly there either: ${flown.message})` };
}

/**
 * Fly to a standing spot near `destination` and land on it. With nowhere to land (a point in the air beside a wall:
 * seen live as goTo (-295, 69, 11), 5 up next to a pixel-art wall), hover at the destination instead.
 */
async function flyToStand(bot: Bot, destination: Vec3, reach: number, label: string): Promise<SkillResult> {
  const spot = findStandSpotNear(bot, destination, reach);
  if (!spot) return hoverAt(bot, destination, reach, label);
  const flight = await flyTo(bot, spot, `${label} at ${fmt(destination)}`);
  if (!flight.ok) return flight;
  await land(bot);
  const p = bot.entity.position;
  return {
    ok: true,
    message: `flew to ${label} at ${fmt(destination)}`,
    state: { position: { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100, z: Math.round(p.z * 100) / 100 }, flew: true },
  };
}

/** Creative: fly to a clear spot within `reach` of `destination` and stay airborne there. */
async function hoverAt(bot: Bot, destination: Vec3, reach: number, label: string): Promise<SkillResult> {
  const spot = findHoverSpotNear(bot, destination, reach);
  if (!spot) return { ok: false, message: `no clear spot to land or hover near ${label}` };
  const flight = await flyTo(bot, spot, `${label} at ${fmt(destination)}`);
  if (!flight.ok) return flight;
  const p = bot.entity.position;
  return {
    ok: true,
    message: `flew to ${label} at ${fmt(destination)} (hovering: nothing to stand on there)`,
    state: { position: { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100, z: Math.round(p.z * 100) / 100 }, flew: true, hovering: true },
  };
}

/**
 * The full `stop` skill from the catalogue: flips the per-bot cancellation
 * flag (so tick-loop skills like `followPlayer` / `attack` / `flee` exit
 * promptly) and cancels any active pathfinder goal. Safe to call when nothing
 * is in flight — the flag is reset by each cancellable skill on entry.
 */
export async function stop(bot: Bot): Promise<SkillResult> {
  const state = getBotState(bot.username);
  state?.cancellation.request();
  const pBot = bot as BotWithPathfinder;
  pBot.pathfinder?.stop();
  return { ok: true, message: "stopped" };
}

export interface FollowPlayerParams {
  player: string;
  dist?: number;
}

/**
 * Sustained follow. Sets a dynamic pathfinder GoalFollow and parks in a tick
 * loop until cancellation is requested (player says "stop" → side-channel in
 * event-hooks, or Claude calls the `stop` skill) or the player leaves the
 * server. The skill returns only when one of those conditions fires —
 * blocking the agent loop is intentional, matching `mineBlock`'s shape.
 */
export async function followPlayer(
  bot: Bot,
  { player, dist = FOLLOW_DEFAULT_DIST }: FollowPlayerParams,
): Promise<SkillResult> {
  if (!player) return { ok: false, message: "player name required" };
  if (dist < 1 || dist > FOLLOW_MAX_DIST) {
    return { ok: false, message: `dist must be between 1 and ${FOLLOW_MAX_DIST}, got ${dist}` };
  }

  const playerInfo = bot.players[player];
  if (!playerInfo?.entity) {
    return { ok: false, message: `player "${player}" is not visible to the bot` };
  }

  const pBot = bot as BotWithPathfinder;
  ensureMovements(pBot);

  const state = getBotState(bot.username);
  state?.cancellation.begin();

  pBot.pathfinder.setGoal(new goals.GoalFollow(playerInfo.entity, dist), true);

  try {
    while (true) {
      if (state?.cancellation.isRequested()) {
        return { ok: true, message: `stopped following ${player}` };
      }
      const current = bot.players[player]?.entity;
      if (!current) {
        return { ok: false, message: `lost sight of ${player} (left server or moved out of range)` };
      }
      // Pathfinder only steers while walking; when parked next to the player
      // the bot would otherwise stare at whatever it last walked toward.
      if (!pBot.pathfinder.isMoving() && current.position.distanceTo(bot.entity.position) <= FOLLOW_LOOK_RANGE) {
        bot.lookAt(current.position.offset(0, current.height ?? 1.62, 0)).catch(() => {});
      }
      await sleep(FOLLOW_TICK_MS);
    }
  } finally {
    pBot.pathfinder.setGoal(null);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Resolved = { ok: true; destination: Vec3; label: string } | { ok: false; message: string };

function resolveTarget(bot: Bot, target: GoToTarget): Resolved {
  switch (target.kind) {
    case "coords": {
      const { x, y, z } = target.coords;
      return { ok: true, destination: new Vec3(x, y, z), label: "coords" };
    }
    case "entity": {
      const entity = findEntityByName(bot, target.entity);
      if (!entity) return { ok: false, message: `entity "${target.entity}" not visible to the bot` };
      return { ok: true, destination: entity.position.clone(), label: target.entity };
    }
    case "block": {
      const r = resolveBlock(bot, target.block);
      if (!r.ok) return { ok: false, message: `block ${r.message}` };
      const found = bot.findBlock({
        point: bot.entity.position,
        matching: r.data.id,
        maxDistance: SEARCH_RADIUS_FOR_BLOCK,
      });
      if (!found) {
        return { ok: false, message: `no ${r.normalized} within ${SEARCH_RADIUS_FOR_BLOCK} blocks` };
      }
      return { ok: true, destination: found.position.clone(), label: r.normalized };
    }
  }
}

function findEntityByName(bot: Bot, name: string) {
  const player = bot.players[name];
  if (player?.entity) return player.entity;

  const lower = name.toLowerCase();
  let best: { entity: NonNullable<ReturnType<Bot["nearestEntity"]>>; dist: number } | null = null;
  const me = bot.entity.position;
  for (const id of Object.keys(bot.entities)) {
    const entity = bot.entities[id];
    if (!entity || entity.id === bot.entity.id) continue;
    if (entity.name?.toLowerCase() !== lower && entity.username?.toLowerCase() !== lower) continue;
    const dist = me.distanceTo(entity.position);
    if (!best || dist < best.dist) best = { entity, dist };
  }
  return best?.entity ?? null;
}

function fmt(v: Vec3): string {
  return `(${Math.round(v.x)}, ${Math.round(v.y)}, ${Math.round(v.z)})`;
}

