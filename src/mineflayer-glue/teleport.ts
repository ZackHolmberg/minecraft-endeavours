/**
 * Teleport awareness. A `/tp` (or a respawn) moves the bot without any skill running, so the per-task context showed
 * the new position but nothing said it had changed, and the recent conversation still described the old place: the
 * model answered "still stuck in this pit" after being teleported out of it (2026-12-20 live session). This records
 * a server-side jump in the actions log ("recent actions" in every task's context) so the model knows earlier talk
 * about its surroundings is stale.
 *
 * mineflayer emits `move` after every position it sends (its own walking, physics) and `forcedMove` after the server
 * sets its position (teleport, respawn, a correction): comparing the two tells a jump from a step.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { BotState } from "../state/index.js";

/** Server corrections (rubber-banding, a pushed step) stay under this; teleports don't. */
export const TELEPORT_MIN_BLOCKS = 16;
const RESPAWN_WINDOW_MS = 15_000;

interface Point { x: number; y: number; z: number }
const fmt = (p: Point): string => `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`;

/** Actions-log line for a server-side move, or null for a small correction. */
export function describeForcedMove(from: Point | null, to: Point, respawned: boolean): string | null {
  if (respawned) return `respawned at ${fmt(to)}${from ? ` (was at ${fmt(from)})` : ""}: anything said earlier about your surroundings is out of date`;
  if (!from) return null;
  const dist = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
  if (dist < TELEPORT_MIN_BLOCKS) return null;
  return `was teleported ${Math.round(dist)} blocks, from ${fmt(from)} to ${fmt(to)}: anything said earlier about your surroundings is out of date`;
}

export function watchTeleports(bot: Bot, state: BotState, tag: string): void {
  // mineflayer answers a server position packet by sending the new position (which emits `move` with the position
  // it last sent, i.e. where the bot was) and only then emits `forcedMove`, so the jump's start is the last `move`'s
  // argument, not the bot's position.
  let before: Vec3 | null = null;
  let joined = false;
  let respawnedAt = 0;
  bot.on("respawn", () => { respawnedAt = Date.now(); });
  bot.on("move", (oldPos: Vec3) => { before = oldPos.clone(); });
  bot.on("forcedMove", () => {
    if (!bot.entity) return;
    const to = bot.entity.position.clone();
    const respawned = Date.now() - respawnedAt < RESPAWN_WINDOW_MS;
    if (respawned) respawnedAt = 0;
    // The first position after joining is where the server put us, not a jump (the last one sent was 0 0 0).
    const line = joined ? describeForcedMove(before, to, respawned) : null;
    joined = true;
    if (!line) return;
    console.log(`${tag} ${line}`);
    state.actions.record(line);
  });
}
