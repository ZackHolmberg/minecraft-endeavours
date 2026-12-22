/** Bot-bound half of the role's chores: what each one actually does. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import type { ChoreRunContext, ChoreWork } from "../jobs/runner.js";
import type { StepResult } from "../jobs/types.js";
import { createFollowDeps } from "../jobs/steps/follow.js";
import { dropItem } from "../skills/inventory.js";
import { navigate } from "../skills/navigation.js";
import { getBotState } from "../state/index.js";
import { goInside, sleepAlong } from "./bedtime.js";
import type { RoleView } from "./chores.js";
import { dist3, nearestMember } from "./group.js";
import type { Guard } from "./guard-fight.js";
import type { ItemWorker } from "./item-work.js";
import type { Chore, P3, SeenPlayer } from "./types.js";
import { fail, ok, sleepAbortable } from "./result.js";
import { isDarkHours } from "../skills/auto-behaviors.js";
import { pickWanderSpot } from "./wander.js";

const { goals } = pathfinderPkg;

/** Walking back ends this close to a group member: with them, not on top of them. */
const RETURN_TO = 10;
const RETURN_FOLLOW_DIST = 6;
const RETURN_MAX_MS = 3 * 60_000;
/** The group is out of view: maybe a long way, after dying and waking up at a bed or the spawn point. */
const SEARCH_MAX_MS = 9 * 60_000;
/** Closer than this to where they were last seen, the usual search takes over. */
const SEARCH_NEAR = 32;
const HOP = 40;
const HOP_MS = 25_000;
/** Legs in a row that got nowhere before giving up. */
const MAX_BAD_HOPS = 4;
/** Turns tried after a leg that failed, in radians. */
const DETOURS = [0, 0.8, -0.8, 1.5];
const WANDER_MAX_MS = 60_000;
const GUARD_MAX_MS = 60_000;
const GATHER_MAX_MS = 5 * 60_000;
const PICKUP_MAX_MS = 25_000;
/** A whole night in bed, when it doesn't get skipped. */
const SLEEP_MAX_MS = 10 * 60_000;
const INSIDE_MAX_MS = 60_000;
const WANDER_WALK_MS = 25_000;

/** Stopped from outside: the job was cancelled, or the runner's own timeout raised the stop flag. */
const stoppedFn = (bot: Bot, ctx: ChoreRunContext) => (): boolean => ctx.signal.aborted || getBotState(bot.username)?.cancellation.isRequested() === true;

/** Walk in legs toward where the group was last seen, until somebody comes into view or it is close by. */
async function walkBack(bot: Bot, to: P3, seen: () => boolean, ctx: ChoreRunContext): Promise<void> {
  const stopped = stoppedFn(bot, ctx);
  getBotState(bot.username)?.cancellation.begin();
  await sleepAbortable(1_500, ctx.signal); // just respawned: the new position takes a moment to arrive
  const left = (): number => Math.hypot(to.x - bot.entity.position.x, to.z - bot.entity.position.z);
  let bad = 0;
  while (!stopped() && !seen() && left() > SEARCH_NEAR && bad < MAX_BAD_HOPS && Date.now() < ctx.deadline - HOP_MS) {
    const me = bot.entity.position.clone();
    const before = left();
    const at = Math.atan2(to.z - me.z, to.x - me.x) + DETOURS[bad]!;
    const hop = Math.min(HOP, before);
    const x = Math.round(me.x + Math.cos(at) * hop);
    const z = Math.round(me.z + Math.sin(at) * hop);
    ctx.progress(`walking back to the group, ${Math.round(before)} blocks to go`);
    await navigate(bot, new goals.GoalNearXZ(x, z, 4), { label: "the way back to the group", target: new Vec3(x, me.y, z), timeoutMs: HOP_MS, escape: "none" });
    bad = left() < before - 8 ? 0 : bad + 1;
  }
}

/** Follow the nearest member (or search from where the group was last seen) until close to them, then stop. */
async function returnToGroup(bot: Bot, view: RoleView, ctx: ChoreRunContext): Promise<StepResult> {
  const a = view.anchor;
  if (a.kind === "none") return ok("nobody to return to");
  const target = a.kind === "group" ? nearestMember(view.obs.self, a.members)!.player : { name: a.name, pos: a.lastSeen };
  const inView = (): boolean => Boolean(bot.players[target.name]?.entity);
  if (a.kind === "lost") await walkBack(bot, target.pos, inView, ctx);
  if (ctx.signal.aborted) return fail("cancelled", "stopped");
  const arrived = new AbortController();
  const relay = (): void => arrived.abort();
  ctx.signal.addEventListener("abort", relay, { once: true });
  if (ctx.signal.aborted) relay();
  let close = false;
  const watch = setInterval(() => {
    const e = bot.players[target.name]?.entity;
    if (!e || !bot.entity || dist3(e.position, bot.entity.position) > RETURN_TO) return;
    close = true;
    arrived.abort();
  }, 250);
  try {
    const out = await createFollowDeps(bot).run(
      { player: target.name, dist: RETURN_FOLLOW_DIST, lastSeen: { ...target.pos } },
      { signal: arrived.signal, jobId: ctx.jobId, deadline: ctx.deadline, record: ctx.record, progress: ctx.progress },
    );
    if (close) return ok(`back with ${target.name}`);
    if (ctx.signal.aborted) return fail("cancelled", "stopped");
    return out.ok ? fail("timeout", `didn't get back to ${target.name} in time`) : fail(out.kind, out.detail);
  } finally {
    clearInterval(watch);
    ctx.signal.removeEventListener("abort", relay);
  }
}

async function wander(bot: Bot, view: RoleView, ctx: ChoreRunContext): Promise<StepResult> {
  const a = view.anchor;
  if (a.kind !== "group") return ok("nobody to wander around");
  const stopped = stoppedFn(bot, ctx);
  getBotState(bot.username)?.cancellation.begin();
  // around the nearest member rather than the centroid when the group is spread out
  const near = nearestMember(view.obs.self, a.members)!;
  const centre: P3 = a.members.some((m) => dist3(m.pos, a.centre) <= 16) ? a.centre : near.player.pos;
  const spot = pickWanderSpot((p) => bot.blockAt(p), view.obs.self, centre, Math.random, isDarkHours(bot.time?.timeOfDay));
  if (!spot) return fail("no_source", "no natural spot to wander to here");
  const r = await navigate(bot, new goals.GoalNear(spot.x, spot.y, spot.z, 1), {
    label: `a spot near the group (${spot.x}, ${spot.y}, ${spot.z})`,
    target: spot,
    timeoutMs: WANDER_WALK_MS,
    escape: "none",
  });
  if (stopped()) return fail("cancelled", "stopped");
  if (!r.ok) return fail("unreachable", r.message);
  // look around like someone who just walked up to have a look
  const looks = 2 + Math.floor(Math.random() * 3);
  for (let i = 0; i < looks && !stopped(); i++) {
    await bot.look(Math.random() * 2 * Math.PI, (Math.random() - 0.5) * 0.5, false).catch(() => {});
    await sleepAbortable(900 + Math.random() * 1_600, ctx.signal);
  }
  return ok(`wandered to ${spot.x}, ${spot.y}, ${spot.z}`);
}

/** Walk onto a dropped item; the server hands it over on contact. */
async function pickUp(bot: Bot, at: P3 | undefined, ctx: ChoreRunContext): Promise<StepResult> {
  if (!at) return ok("nothing to pick up");
  getBotState(bot.username)?.cancellation.begin();
  const r = await navigate(bot, new goals.GoalNear(at.x, at.y, at.z, 0.8), { label: "some food on the ground", target: new Vec3(at.x, at.y, at.z), timeoutMs: PICKUP_MAX_MS - 5_000, escape: "none" });
  await sleepAbortable(800, ctx.signal);
  return r.ok ? ok("picked up some food") : fail("unreachable", r.message);
}

/** Toss the surplus away from everybody, so it doesn't land in someone's pockets. */
async function tidy(bot: Bot, drops: Chore["drops"], members: readonly SeenPlayer[], ctx: ChoreRunContext): Promise<StepResult> {
  const me = bot.entity.position;
  const near = nearestMember(me, members)?.player.pos;
  if (near) await bot.look(Math.atan2(-(me.x - near.x), -(me.z - near.z)), 0, true).catch(() => {});
  for (const d of drops ?? []) {
    if (ctx.signal.aborted) return fail("cancelled", "stopped");
    const r = await dropItem(bot, d);
    if (!r.ok) return fail("internal", r.message);
  }
  return ok(`threw out ${(drops ?? []).map((d) => `${d.count} ${d.item}`).join(", ")}`);
}

/** The group as it was when the chore began, at its members' current positions. */
const liveMembers = (bot: Bot, view: RoleView) => (): SeenPlayer[] =>
  view.anchor.kind !== "group" ? [] : view.anchor.members.map((m) => ({ name: m.name, pos: bot.players[m.name]?.entity?.position ?? m.pos }));

export function createChoreWork(bot: Bot, guard: Guard, items: ItemWorker): (chore: Chore, view: RoleView) => ChoreWork {
  return (chore, view) => {
    switch (chore.kind) {
      case "guard":
        return { maxMs: GUARD_MAX_MS, run: (ctx) => guard.run(liveMembers(bot, view), ctx) };
      case "gather":
      case "cook":
      case "food": {
        const members = liveMembers(bot, view);
        const at = (): P3[] => members().map((m) => m.pos);
        // apples take a while to find: only once the players have been asked
        return { maxMs: GATHER_MAX_MS, run: (ctx) => (chore.kind === "food" ? items.feed(at, ctx, view.askedForFood) : items.run(chore.goals ?? [], at, ctx)) };
      }
      case "pickup":
        return { maxMs: PICKUP_MAX_MS, run: (ctx) => pickUp(bot, chore.at, ctx) };
      case "sleep":
        return { maxMs: SLEEP_MAX_MS, run: (ctx) => sleepAlong(bot, view.obs.inBed, ctx) };
      case "inside":
        return { maxMs: INSIDE_MAX_MS, run: (ctx) => goInside(bot, liveMembers(bot, view)(), ctx) };
      case "tidy":
        return { maxMs: PICKUP_MAX_MS, run: (ctx) => tidy(bot, chore.drops, liveMembers(bot, view)(), ctx) };
      case "return":
        return { maxMs: view.anchor.kind === "lost" ? SEARCH_MAX_MS : RETURN_MAX_MS, run: (ctx) => returnToGroup(bot, view, ctx) };
      case "wander":
        return { maxMs: WANDER_MAX_MS, run: (ctx) => wander(bot, view, ctx) };
    }
  };
}
