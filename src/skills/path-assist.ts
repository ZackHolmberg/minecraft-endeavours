/**
 * Path assist: steps mineflayer-pathfinder plans but its executor can't make, mostly in water.
 *
 * Dive. In water it holds jump on every tick, so the bot floats to the surface and a path node below it (a planned
 * swim under a ledge, through a flooded passage) is never reached: seen live, the bot bobbed at y≈59 under a node at
 * y=56 and the path reset as stuck every 3.5 s for five minutes. When the next node is below the feet, this releases
 * jump after the executor's tick, and the bot sinks (~2 blocks/s) to it.
 *
 * Low ceiling. Swimming at the surface under a ceiling one block above the water, holding jump pushes the head into
 * it, and the body can neither slide past a corner nor enter the next cell (seen live: motionless for four minutes
 * at a diagonal step past a head-height block, re-planned every 3.5 s). Under a tight ceiling this keeps the feet at
 * the next node's height: jump only while below it.
 *
 * Corners. pathfinder plans a diagonal step when either side cell is open, and on land the body slides past the
 * blocked corner. In water it doesn't: pressing into the wall triggers the physics' climb-out-of-water impulse, which
 * pins the head under a low ceiling, and the bot stops dead (seen live: four minutes at one diagonal step past a
 * head-height moss block). On a diagonal swim step with a blocked corner, this swims along the open side first.
 *
 * Dig while swimming. The executor starts a dig only when `bot.entity.onGround`; a path node
 * that needs a block broken while the bot is swimming (a clay block in a flooded tunnel, the dirt at a cave mouth
 * under water) is never dug, the executor just waits, and the move ends as stuck. This digs the node's next block
 * for it from the water and hands the node back: the pathfinder carries on once the node's `toBreak` list is empty.
 *
 * It only digs what the planner already put on the path, so the same rules hold (natural terrain only, never a
 * build, never under a falling block). Digging in water is slow (5x, and 5x again off the ground without Aqua
 * Affinity); `navigate` counts it as busy rather than stuck, and the drowning reflex still takes over if air runs low.
 */
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import type { BotWithPathfinder } from "./pathfinder-config.js";

interface PathNodeLike { x: number; y: number; z: number; toBreak?: Array<{ x: number; y: number; z: number }> }

const installed = new WeakSet<object>();
const digging = new WeakSet<object>();

/** True while this helper is digging for the path (for navigate's stuck check). */
export function isAssistDigging(bot: object): boolean {
  return digging.has(bot);
}

/** The block a swimming bot should dig now for the path, or null. Pure apart from `blockAt`; exported for tests. */
export function swimDigTarget(
  state: { inWater: boolean; onGround: boolean; pathfinderDigging: boolean },
  path: readonly PathNodeLike[],
  blockAt: (p: Vec3) => Pick<Block, "name" | "boundingBox"> | null,
): { node: PathNodeLike; pos: Vec3 } | null {
  if (!state.inWater || state.onGround || state.pathfinderDigging) return null;
  const node = path[0];
  const next = node?.toBreak?.[0];
  if (!node || !next) return null;
  const pos = new Vec3(next.x, next.y, next.z);
  const block = blockAt(pos);
  if (!block) return null;
  if (block.boundingBox === "empty") {
    node.toBreak!.shift(); // already gone (dug, washed away): nothing to do for this one
    return null;
  }
  return { node, pos };
}

/**
 * Should a swimming bot let go of jump this tick? Yes to sink to a node more than ~half a block below the feet, and,
 * under a tight ceiling (solid two above the feet or above the next node's feet), once the feet are up at the next
 * node's height. Pure.
 */
export function shouldReleaseJump(
  state: { inWater: boolean; feetY: number; tightCeiling: boolean },
  next: { y: number } | undefined,
): boolean {
  if (!state.inWater || !next) return false;
  if (next.y < state.feetY - SINK_MARGIN) return true;
  return state.tightCeiling && state.feetY >= next.y;
}
const SINK_MARGIN = 0.4;

/**
 * On a diagonal swim step (feet cell to a node cell one over in both x and z) whose corner is blocked, the centre of
 * the open side cell, to swim to first; null when the step isn't diagonal or neither or both sides are open (leave
 * it to the executor). The body (0.6 wide) only clears the blocked corner from that centre, so the caller holds the
 * waypoint until it gets there rather than re-deciding as the feet cross a cell edge. `clear(x, z)`: the cell at
 * that column is free at the feet and head heights. Pure.
 */
export function cornerWaypoint(
  feet: { x: number; z: number },
  next: { x: number; z: number },
  clear: (x: number, z: number) => boolean,
): { x: number; z: number } | null {
  const fx = Math.floor(feet.x);
  const fz = Math.floor(feet.z);
  const nx = Math.floor(next.x);
  const nz = Math.floor(next.z);
  if (Math.abs(nx - fx) !== 1 || Math.abs(nz - fz) !== 1) return null;
  const xOpen = clear(nx, fz);
  const zOpen = clear(fx, nz);
  if (xOpen === zOpen) return null;
  return xOpen ? { x: nx + 0.5, z: fz + 0.5 } : { x: fx + 0.5, z: nz + 0.5 };
}
/**
 * A thin floor block (carpet-height: pathfinder walks through these as if empty) to break before stepping onto it:
 * the next node stands on it, it's a step up from the feet, and the cell two above it is solid. prismarine-physics
 * can't make that step: its step-up lifts the body until it touches the ceiling exactly, and float error counts the
 * touch as a collision, so the bot stands still (seen live: a moss carpet under a 2-high cave roof). Vanilla
 * Minecraft lets a player through; the planner (`lowCarpetCost` in pathfinder-config) prices the break. Pure.
 */
export function carpetStepTarget(
  state: { onGround: boolean; feet: { x: number; y: number; z: number } },
  next: { x: number; y: number; z: number } | undefined,
  blockInfo: (x: number, y: number, z: number) => { carpet: boolean; solid: boolean },
): { x: number; y: number; z: number } | null {
  if (!state.onGround || !next) return null;
  const x = Math.floor(next.x);
  const y = Math.floor(next.y);
  const z = Math.floor(next.z);
  if (next.y <= state.feet.y + 0.01) return null; // no step up
  if (Math.hypot(next.x - state.feet.x, next.z - state.feet.z) > 1.5) return null;
  if (!blockInfo(x, y, z).carpet || !blockInfo(x, y + 2, z).solid) return null;
  return { x, y, z };
}

/** Close enough to the side cell's centre to make the straight step on. */
const WAYPOINT_REACH = 0.15;
/** Give up on a waypoint after this (the executor then re-plans as usual). */
const WAYPOINT_MS = 4000;

export function installPathAssist(bot: BotWithPathfinder): void {
  if (installed.has(bot)) return;
  installed.add(bot);

  // The executor's own array (shifted as nodes are reached), captured from path_update.
  let livePath: PathNodeLike[] = [];
  bot.on("path_update" as never, ((r: { path: PathNodeLike[] }) => { livePath = r.path; }) as never);
  const clear = (): void => { livePath = []; };
  bot.on("goal_updated" as never, clear as never);
  bot.on("path_reset" as never, clear as never);
  bot.on("path_stop" as never, clear as never);

  let waypoint: { x: number; z: number; node: PathNodeLike; until: number } | null = null;
  // Registered after the pathfinder's own physicsTick handler (it is loaded with the bot), so this runs after the
  // executor has set its controls for the tick and can take jump back off.
  bot.on("physicsTick", () => {
    if (!bot.entity) return;
    const inWater = (bot.entity as { isInWater?: boolean }).isInWater === true;
    const next = livePath[0];
    if (inWater && next && bot.pathfinder.isMoving()) {
      const feet = bot.entity.position;
      const solid = (x: number, y: number, z: number): boolean => bot.blockAt(new Vec3(x, y, z), false)?.boundingBox === "block";
      const tightCeiling =
        solid(Math.floor(feet.x), Math.floor(feet.y) + 2, Math.floor(feet.z)) ||
        solid(Math.floor(next.x), Math.floor(next.y) + 2, Math.floor(next.z));
      if (shouldReleaseJump({ inWater, feetY: feet.y, tightCeiling }, next)) bot.setControlState("jump", false);
      if (waypoint && (waypoint.node !== next || Date.now() > waypoint.until)) waypoint = null;
      if (!waypoint) {
        const fy = Math.floor(feet.y);
        const open = (x: number, y: number, z: number): boolean => bot.blockAt(new Vec3(x, y, z), false)?.boundingBox === "empty";
        const w = cornerWaypoint(feet, next, (x, z) => open(x, fy, z) && open(x, fy + 1, z));
        if (w) waypoint = { ...w, node: next, until: Date.now() + WAYPOINT_MS };
      }
      if (waypoint) {
        const dx = waypoint.x - feet.x;
        const dz = waypoint.z - feet.z;
        if (Math.hypot(dx, dz) < WAYPOINT_REACH) {
          waypoint = null; // there: the rest is a straight step the executor makes
        } else {
          // Same yaw convention as the executor: look(atan2(-dx, -dz)). Forced, so it holds over the executor's look.
          void bot.look(Math.atan2(-dx, -dz), 0, true).catch(() => {});
          bot.setControlState("forward", true);
          bot.setControlState("sprint", false);
        }
      }
    } else {
      waypoint = null;
    }
    if (digging.has(bot)) return;
    const m = bot.pathfinder.movements as unknown as { carpets?: Set<number>; blocksCantBreak?: Set<number> } | undefined;
    if (next && bot.pathfinder.isMoving() && m?.carpets) {
      const c = carpetStepTarget({ onGround: bot.entity.onGround, feet: bot.entity.position }, next, (x, y, z) => {
        const b = bot.blockAt(new Vec3(x, y, z), false);
        return { carpet: !!b && m.carpets!.has(b.type), solid: b?.boundingBox === "block" };
      });
      const block = c && bot.blockAt(new Vec3(c.x, c.y, c.z), false);
      if (block && !m.blocksCantBreak?.has(block.type) && bot.canDigBlock(block)) {
        digging.add(bot);
        void dig(bot, block, null, "to step onto under a low roof").finally(() => digging.delete(bot));
        return;
      }
    }
    const t = swimDigTarget(
      { inWater, onGround: bot.entity.onGround, pathfinderDigging: bot.pathfinder.isMining() },
      livePath,
      (p) => bot.blockAt(p, false),
    );
    if (!t) return;
    const block = bot.blockAt(t.pos, false);
    if (!block || !bot.canDigBlock(block)) return; // out of reach for now: the current may carry us closer
    digging.add(bot);
    void dig(bot, block, t.node, "for the path while swimming").finally(() => digging.delete(bot));
  });
}

async function dig(bot: Bot & BotWithPathfinder, block: Block, node: PathNodeLike | null, why: string): Promise<void> {
  try {
    const tool = bot.pathfinder.bestHarvestTool(block);
    if (tool) await bot.equip(tool, "hand").catch(() => {});
    await bot.dig(block, true);
    const first = node?.toBreak?.[0];
    if (first && first.x === block.position.x && first.y === block.position.y && first.z === block.position.z) node!.toBreak!.shift();
    console.log(`[${bot.username}] [path-assist] dug ${block.name} at ${block.position} ${why}`);
  } catch (err) {
    console.warn(`[${bot.username}] [path-assist] couldn't dig ${block.name} at ${block.position}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
