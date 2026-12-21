/**
 * Cost model for "is a better tool worth making first?" (pure, no bot).
 *
 * A tool is either a REQUIREMENT (the block drops nothing without it: a pickaxe for stone and ores, a hoe to till; the
 * planner's gather/build logic handles those) or a SPEED-UP (the job finishes without it, only slower: an axe for logs,
 * a pickaxe for tunnelling, a shovel for sand). This module only prices speed-ups: how many seconds a plan takes with
 * the tools it holds at each step, so `withSpeedups` (plan.ts) and the find job's tool prep can compare "as planned"
 * against "make the tool first".
 *
 * Dig time is the vanilla formula on the ground, no Efficiency / Haste: per tick a block takes
 * speed / hardness / (30 if the tool can harvest it, else 100) of its health, so stone by hand = 7.5 s, with a wooden
 * pickaxe 1.15 s, a stone one 0.6 s; an oak log by hand 3 s, wooden axe 1.5 s.
 */
import { parseTool, type ToolKind } from "./knowledge/index.js";
import type { RecipeBook } from "./recipes.js";
import type { Step, WorldView } from "./types.js";

/** Staircase cells dug per block of depth (a 2-high step every block down, plus the turn cells; kept conservative). */
export const TUNNEL_CELLS_PER_Y = 2;
/** Cells a branch tunnel / rake adds once the band is reached (the explorer digs up to ~140; assume part of that). */
export const TUNNEL_RAKE_CELLS = 40;
/** Walking + pickup per gathered item, by what is being gathered (shared work cancels out between two plans). */
const WALK_S: Record<ToolKind | "other", number> = { axe: 1.5, pickaxe: 0.5, shovel: 0.5, hoe: 0.5, sword: 1, other: 1 };
/** Ores sit apart: walking between them dominates. */
const ORE_WALK_S = 3;
/** One craft / station placement (window clicks are paced 120 ms; a placement needs a spot). */
export const STEP_S = 0.8;
/** A smelt or withdraw costs about the same in any variant of a plan; a flat charge keeps prefixes honest. */
const OTHER_STEP_S = 2;

/** Seconds to break one `block` holding `tool` (null = hand). Infinity for an unknown block. */
export function digSeconds(book: RecipeBook, block: string, tool: string | null): number {
  const info = book.digInfo(block);
  if (!info) return Infinity;
  if (info.hardness <= 0) return 0.05;
  const kindOk = tool !== null && info.kind !== null && parseTool(tool)?.kind === info.kind;
  const speed = kindOk ? book.toolSpeed(block, tool) : 1;
  const canHarvest = info.harvest === null || (tool !== null && info.harvest.has(tool));
  const perTick = speed / info.hardness / (canHarvest ? 30 : 100);
  if (perTick >= 1) return 0.05;
  return Math.ceil(1 / perTick) / 20;
}

/** Cells of stone and of deepslate a staircase from `fromY` down into `yRange` digs (0 when already in or below it). */
export function tunnelCells(fromY: number, yRange: readonly [number, number]): { stone: number; deepslate: number } {
  const mid = Math.round((yRange[0] + yRange[1]) / 2);
  const depth = Math.max(0, Math.floor(fromY) - mid);
  if (depth === 0) return { stone: 0, deepslate: 0 };
  const total = depth * TUNNEL_CELLS_PER_Y + TUNNEL_RAKE_CELLS;
  // stone down to Y 0, deepslate below (the real boundary wobbles between Y 0 and 8)
  const deepShare = mid >= 0 ? 0 : Math.min(1, -mid / Math.max(1, depth));
  const deepslate = Math.round(total * deepShare);
  return { stone: total - deepslate, deepslate };
}

/** Best tool of `kind` among `held` items, by mining speed on `block` (null: none / only the hand). */
export function bestToolFor(book: RecipeBook, held: Readonly<Record<string, number>>, block: string): string | null {
  const kind = book.digInfo(block)?.kind;
  if (!kind) return null;
  let best: string | null = null;
  let bestT = digSeconds(book, block, null);
  for (const [item, n] of Object.entries(held)) {
    if (n <= 0 || parseTool(item)?.kind !== kind) continue;
    const t = digSeconds(book, block, item);
    if (t < bestT) {
      best = item;
      bestT = t;
    }
  }
  return best;
}

export interface CostOptions {
  /** Role chores with a leash (no explore): searches never tunnel, so no tunnel cells are priced. */
  bounded?: boolean;
  /** Extra digging to price after the plan, e.g. the find job's staircase: block → cells. */
  extraDig?: Readonly<Record<string, number>>;
}

/**
 * Estimated seconds to run `steps` from `view`, holding at each step the tools held so far (the bag plus the tools the
 * plan crafted earlier). Gathers price dig + walk per item; an underground search hint adds the staircase it will
 * probably dig (unless `bounded`). Crafts and placements are {@link STEP_S}. Not a forecast of wall time: only good for
 * comparing two plans for the same goals.
 */
export function planSeconds(book: RecipeBook, view: WorldView, steps: readonly Step[], opts: CostOptions = {}): number {
  const held: Record<string, number> = { ...view.inventory };
  let t = 0;
  const dig = (block: string, n: number): number => n * digSeconds(book, block, bestToolFor(book, held, block));
  for (const s of steps) {
    switch (s.op) {
      case "gather": {
        const block = s.blocks[0];
        if (!block) break;
        const kind = book.digInfo(block)?.kind ?? null;
        const walk = /_ore$/.test(block) ? ORE_WALK_S : WALK_S[kind ?? "other"];
        t += dig(block, s.count) + s.count * walk;
        if (!opts.bounded && s.searchHint?.kind === "underground" && s.searchHint.yRange) {
          const cells = tunnelCells(view.position.y, s.searchHint.yRange);
          t += dig("stone", cells.stone) + dig("deepslate", cells.deepslate);
        }
        held[s.item] = (held[s.item] ?? 0) + s.count;
        break;
      }
      case "craft":
        t += STEP_S;
        held[s.item] = (held[s.item] ?? 0) + s.count;
        break;
      case "place_station":
        t += STEP_S;
        break;
      case "smelt":
      case "hunt":
      case "withdraw":
        t += OTHER_STEP_S;
        break;
    }
  }
  for (const [block, cells] of Object.entries(opts.extraDig ?? {})) t += dig(block, cells);
  return t;
}
