/**
 * The game's own half body width is a 32-bit 0.3. mineflayer's physics uses the 64-bit one, and at a few coordinates
 * (x or z = ±2, ±32, ±512) `edge - 0.3 + 0.3` comes out a hair past the edge: the bot counts as already inside the
 * block it leans on, walks into it, and the server puts it back. It then never gets up a step there, however often it
 * tries. The 32-bit value adds and subtracts without rounding anywhere in the world.
 */
import type { Bot } from "mineflayer";

export const HALF_WIDTH = Math.fround(0.3);

export function fixBodyWidth(bot: Bot): void {
  const set = (): void => {
    const physics = (bot as unknown as { physics?: { playerHalfWidth: number } }).physics;
    if (physics) physics.playerHalfWidth = HALF_WIDTH;
  };
  set();
  bot.once("spawn", set);
}
