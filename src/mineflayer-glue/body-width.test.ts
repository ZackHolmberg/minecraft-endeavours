import { describe, expect, it } from "vitest";
import { fixBodyWidth, HALF_WIDTH } from "./body-width.js";

const touches = (w: number, x: number): boolean => x - w + w === x && x + w - w === x;

describe("body width", () => {
  it("with 0.3 the bot sinks into blocks at some coordinates", () => {
    expect([-512, -32, -2, 2, 32, 512].filter((x) => touches(0.3, x))).toEqual([]);
  });
  it("the game's own width touches every block edge exactly", () => {
    for (let x = -100_000; x <= 100_000; x++) if (!touches(HALF_WIDTH, x)) throw new Error(`off at ${x}`);
    for (const x of [29_999_984, -29_999_984]) expect(touches(HALF_WIDTH, x)).toBe(true);
  });
  it("sets it on the bot's physics, also when that comes later", () => {
    let spawned = (): void => {};
    const bot: { physics?: { playerHalfWidth: number }; once: (e: string, f: () => void) => void } = { once: (_e, f) => void (spawned = f) };
    fixBodyWidth(bot as never);
    bot.physics = { playerHalfWidth: 0.3 };
    spawned();
    expect(bot.physics.playerHalfWidth).toBe(HALF_WIDTH);
  });
});
