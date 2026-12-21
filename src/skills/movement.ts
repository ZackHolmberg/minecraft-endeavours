import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";

const { goals } = pathfinderPkg;
import { Vec3 } from "vec3";
import { getBotState } from "../state/index.js";
import { findHoverSpotNear, findStandSpotNear, flyLongTrip, flyTo, land } from "./flight.js";
import { isCreative } from "./game-mode.js";
import { resolveBlock } from "./item-naming.js";
import { liveLookAt, skyAbove } from "./look.js";
import { MAX_THINK_TIMEOUT_MS, navigate } from "./navigation.js";
import { ensureMovements, type BotWithPathfinder } from "./pathfinder-config.js";
import { estimateSurfaceY, formatRoute, GoalOpenSky, planPath, routeLegs, summarizeRoute } from "./route.js";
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
  if (resolved.surface) {
    if (alreadyUnderSky(bot)) return { ok: true, message: "already under open sky: nothing overhead here", state: posState(bot) };
    return goToSurface(bot, destination.y);
  }
  const goal = goalFor(bot, resolved, reach);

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

type Resolved = { ok: true; destination: Vec3; label: string; surface?: boolean } | { ok: false; message: string };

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
    case "surface": {
      const at = liveLookAt(bot);
      const here = bot.entity.position;
      return { ok: true, destination: new Vec3(here.x, estimateSurfaceY(at, here), here.z), label: "open sky", surface: true };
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

type Goal = InstanceType<typeof goals.Goal>;

/** Walking out to the sky: time per planned step (swimming ~2 b/s, digging in water is slow), and the cap. */
const SURFACE_MS_PER_STEP = 1_500;
const SURFACE_MAX_TIMEOUT_MS = 5 * 60_000;
/** Route steps per leg (see `routeLegs`): short enough that each leg's search finishes well inside 3.5 s. */
const SURFACE_LEG_STEPS = 20;
/** Fresh plans from where the bot is (after a leg fails, or at the end of a partial plan) before giving up. */
const SURFACE_REPLANS = 3;
/** A plan that ran out of think time is still walked if it gets at least this many steps along. */
const SURFACE_MIN_PARTIAL_STEPS = 10;

/**
 * Out of a cave to open sky. First plan the whole way with "any open sky" as the goal (a wide search, up to the full
 * think budget), then walk that route in legs of ~20 steps, the last one aiming at the open-sky cell it ends on. A
 * leg that fails re-plans from where the bot is. A plan that ran out of think time but gets well along (its best
 * path, ending nearer the sky) is walked too, then re-planned from its end: three re-plans at most. Walking straight on "any open sky" was seen live to
 * never finish planning in a flooded cave: pathfinder restarts a long search every 3.5 s (see `routeLegs`), so the
 * bot followed ever-changing partial paths, bobbing between a ledge and the water until the time limit. The time
 * limit follows the planned length, not the height.
 */
async function goToSurface(bot: Bot, surfaceY: number): Promise<SkillResult> {
  const pBot = bot as BotWithPathfinder;
  const at = liveLookAt(bot);
  let plan = await planPath(pBot, new GoalOpenSky(at, surfaceY), MAX_THINK_TIMEOUT_MS);
  let summary = summarizeRoute(at, bot.entity.position, plan.path);
  if (!walkable(plan)) {
    return { ok: false, message: formatRoute("open sky", plan, summary, null), state: { ...posState(bot), failure: "no_path" } };
  }
  const deadline = Date.now() + Math.min(SURFACE_MAX_TIMEOUT_MS, BASE_SURFACE_TIMEOUT_MS + plan.path.length * SURFACE_MS_PER_STEP);
  for (let replans = 0; ; replans++) {
    const end = new Vec3(summary.end.x, summary.end.y, summary.end.z);
    const label = `open sky at ${fmt(end)}`;
    let failed: SkillResult | null = null;
    let walked: SkillResult | null = null;
    const complete = plan.status === "success";
    for (const leg of routeLegs(plan.path, SURFACE_LEG_STEPS)) {
      const left = deadline - Date.now();
      const toSky = leg.last && complete;
      const goal = toSky ? new GoalOpenSky(at, surfaceY, end) : new goals.GoalNear(leg.x, leg.y, leg.z, 1);
      walked = await navigate(bot, goal, {
        label,
        target: toSky ? end : new Vec3(leg.x + 0.5, leg.y, leg.z + 0.5),
        timeoutMs: Math.max(1_000, Math.min(left, BASE_LEG_TIMEOUT_MS + leg.steps * SURFACE_MS_PER_STEP)),
        thinkTimeoutMs: MAX_THINK_TIMEOUT_MS,
      });
      if (!walked.ok) { failed = walked; break; }
    }
    if (!failed && walked && complete) return walked;
    const result = failed ?? walked!;
    if ((result.state as { cancelled?: boolean } | undefined)?.cancelled) return result;
    if (replans >= SURFACE_REPLANS || Date.now() >= deadline || alreadyUnderSky(bot)) {
      if (alreadyUnderSky(bot)) return { ok: true, message: `reached open sky at ${fmt(bot.entity.position)}`, state: posState(bot) };
      const stopped: SkillResult = result.ok
        ? { ok: false, message: `walked the best routes found toward open sky but it's not reached yet: now at ${fmt(bot.entity.position)}, still under cover`, state: { ...posState(bot), failure: "no_path" } }
        : result;
      return isCreative(bot) ? flightFallback(bot, end, 1, "open sky", stopped) : stopped;
    }
    plan = await planPath(pBot, new GoalOpenSky(at, surfaceY), MAX_THINK_TIMEOUT_MS);
    summary = summarizeRoute(at, bot.entity.position, plan.path);
    if (!walkable(plan)) {
      return result.ok ? { ok: false, message: formatRoute("open sky", plan, summary, null), state: { ...posState(bot), failure: "no_path" } } : result;
    }
  }
}

/** A complete plan, or one that ran out of think time but gets well along. */
function walkable(plan: { status: string; path: ReadonlyArray<unknown> }): boolean {
  if (plan.status === "success") return plan.path.length > 0;
  return plan.status !== "noPath" && plan.path.length >= SURFACE_MIN_PARTIAL_STEPS;
}

const BASE_LEG_TIMEOUT_MS = 10_000;
const BASE_SURFACE_TIMEOUT_MS = 20_000;

function goalFor(bot: Bot, resolved: Extract<Resolved, { ok: true }>, reach: number): Goal {
  if (resolved.surface) return new GoalOpenSky(liveLookAt(bot), resolved.destination.y);
  const d = resolved.destination;
  return new goals.GoalNear(d.x, d.y, d.z, reach);
}

function alreadyUnderSky(bot: Bot): boolean {
  const p = bot.entity.position.floored();
  return skyAbove(liveLookAt(bot), p.x, p.y, p.z);
}

function posState(bot: Bot): { position: { x: number; y: number; z: number } } {
  const p = bot.entity.position;
  return { position: { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100, z: Math.round(p.z * 100) / 100 } };
}

export interface PlanRouteParams {
  target: GoToTarget;
  reach?: number;
}

/**
 * The route `goTo` would walk to `target`, described without moving: same target resolution, same goal, same
 * movement rules. For "which way to the village / how do we get out of here", so the answer is the path the bot can
 * actually take, not a straight-line guess.
 */
export async function planRoute(bot: Bot, { target, reach = DEFAULT_REACH }: PlanRouteParams): Promise<SkillResult> {
  const pBot = bot as BotWithPathfinder;
  ensureMovements(pBot);
  const resolved = resolveTarget(bot, target);
  if (!resolved.ok) return { ok: false, message: resolved.message };
  if (resolved.surface && alreadyUnderSky(bot)) return { ok: true, message: "already under open sky: nothing overhead here" };
  const route = await planPath(pBot, goalFor(bot, resolved, reach), MAX_THINK_TIMEOUT_MS);
  const summary = summarizeRoute(liveLookAt(bot), bot.entity.position, route.path);
  const label = resolved.surface ? "open sky" : `${resolved.label} at ${fmt(resolved.destination)}`;
  const message = formatRoute(label, route, summary, resolved.surface ? null : resolved.destination);
  return {
    ok: route.status !== "noPath",
    message,
    state: { status: route.status, end: summary.end, steps: summary.steps, ms: route.timeMs },
  };
}

