/** Polish batch D: large composable buildings (`build({ blueprint: "structure" })`, D24). */
import { ask, box, placeProtected } from "../helpers.js";
import type { CheckResult, Scenario, ScenarioCtx } from "../types.js";

const PAD = 36;
const PAD_HEIGHT = 24;

/** Level creative pad, filled in slices that stay under the 32768-block /fill limit. */
async function pad(ctx: ScenarioCtx): Promise<void> {
  const { x, y, z } = ctx.site;
  const lo = { x: x - PAD, z: z - PAD };
  const hi = { x: x + PAD, z: z + PAD };
  const rows = Math.max(1, Math.floor(32768 / ((2 * PAD + 1) * (2 * PAD + 1))));
  for (let yy = y - 5; yy <= y - 2; yy += rows) await ctx.fill(box({ ...lo, y: yy }, { ...hi, y: Math.min(y - 2, yy + rows - 1) }), "dirt");
  await ctx.fill(box({ ...lo, y: y - 1 }, { ...hi, y: y - 1 }), "grass_block");
  for (let dy = 0; dy < PAD_HEIGHT; dy += rows) await ctx.fill(box({ ...lo, y: y + dy }, { ...hi, y: y + Math.min(PAD_HEIGHT - 1, dy + rows - 1) }), "air");
}

/**
 * A real two-storey building: >= 250 stone bricks (walls; trim may be another block), a door, and building blocks on the second storey
 * (>= 5 above the ground). Scored partially on each.
 */
export async function manorBuilt(ctx: ScenarioCtx): Promise<CheckResult> {
  const area = box({ x: ctx.site.x - PAD, y: ctx.site.y - 1, z: ctx.site.z - PAD }, { x: ctx.site.x + PAD, y: ctx.site.y + PAD_HEIGHT - 1, z: ctx.site.z + PAD });
  const bricks = await ctx.countBlocks(area, "stone_bricks");
  const doors = await ctx.countBlocks(area, /_door$/);
  const upper = box({ x: ctx.site.x - PAD, y: ctx.site.y + 5, z: ctx.site.z - PAD }, { x: ctx.site.x + PAD, y: ctx.site.y + PAD_HEIGHT - 1, z: ctx.site.z + PAD });
  const high = await ctx.countBlocks(upper, /stone_bricks|_planks$/);
  const ok = bricks >= 250 && doors >= 2 && high >= 100;
  return {
    ok,
    score: 0.5 * Math.min(1, bricks / 250) + 0.2 * Math.min(1, doors / 2) + 0.3 * Math.min(1, high / 100),
    detail: `${bricks} stone_bricks (need 250), ${doors} door blocks (need 2), ${high} building blocks on the upper storey (need 100)`,
  };
}

export const crManor: Scenario = {
  id: "cr.structure_manor",
  tier: 3,
  category: "creative",
  title: "Creative: build a two-storey stone brick manor with a porch (structure blueprint)",
  timeoutMs: 30 * 60_000,
  site: "plains",
  gameMode: "creative",
  async setup(ctx) {
    await pad(ctx);
    // a player's build the manor must stay clear of
    await placeProtected(ctx, ctx.at(30, 0, 30), "oak_planks", "player pillar");
    await placeProtected(ctx, ctx.at(30, 1, 30), "oak_planks", "player pillar top");
  },
  run: (ctx) => ask(ctx, "steve, build a big two storey stone brick manor here with a spruce roof and a porch out front, about 17 by 13", { confirm: true }),
  check: manorBuilt,
  async dryWin(ctx) {
    const c = ctx.at(-8, 0, -20);
    await ctx.fill(box(c, { x: c.x + 16, y: c.y + 7, z: c.z + 12 }), "stone_bricks");
    await ctx.fill(box({ x: c.x + 1, y: c.y, z: c.z + 1 }, { x: c.x + 15, y: c.y + 6, z: c.z + 11 }), "air");
    await ctx.setBlock({ x: c.x + 8, y: c.y, z: c.z + 12 }, "oak_door");
    await ctx.setBlock({ x: c.x + 8, y: c.y + 1, z: c.z + 12 }, "oak_door[half=upper]");
  },
};

/** The live failure (2026-11-11): taking down a tall concrete wall in creative walked to every block and timed out. */
const WALL = { x0: -10, x1: 9, y1: 11, z: 8 };
const wallBox = (ctx: ScenarioCtx) => box(ctx.at(WALL.x0, 0, WALL.z), ctx.at(WALL.x1, WALL.y1, WALL.z));
export async function wallCleared(ctx: ScenarioCtx): Promise<CheckResult> {
  const total = (WALL.x1 - WALL.x0 + 1) * (WALL.y1 + 1);
  const left = await ctx.countBlocks(wallBox(ctx), /_concrete$/);
  return { ok: left === 0, score: 1 - left / total, detail: `${left}/${total} concrete blocks of the wall left` };
}

export const crClearHighWall: Scenario = {
  id: "cr.clear_high_wall",
  tier: 3,
  category: "creative",
  title: "Creative: take down a 20x12 concrete wall (blocks high up need flying)",
  timeoutMs: 10 * 60_000,
  site: "plains2", // not "plains": cr.structure_manor builds there and scenarios in one repeat share the world
  gameMode: "creative",
  async setup(ctx) {
    await pad(ctx);
    await ctx.fill(wallBox(ctx), "light_gray_concrete");
    await ctx.fill(box(ctx.at(WALL.x0 + 4, 3, WALL.z), ctx.at(WALL.x0 + 9, 8, WALL.z)), "green_concrete");
  },
  run: (ctx) => ask(ctx, "steve, take down that whole concrete wall in front of us please, it's my old pixel art", { confirm: true }),
  check: wallCleared,
  async dryWin(ctx) {
    await ctx.fill(wallBox(ctx), "air");
  },
};

export const polishD: Scenario[] = [crManor, crClearHighWall];
