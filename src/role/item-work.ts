/** Bot-bound side of an item chore: the digging bounds from the live world, and the guards around other people's furnaces. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { ChoreRunContext } from "../jobs/runner.js";
import type { StepResult } from "../jobs/types.js";
import { createStepExecutor } from "../jobs/steps/index.js";
import type { ExcludeFn } from "../jobs/exhausted.js";
import { itemCount } from "../jobs/steps/util.js";
import { buildWorldView } from "../jobs/world-view.js";
import { readWorldKnowledge } from "../memory/world-knowledge.js";
import { plan as planGoals } from "../planner/plan.js";
import { HUNT_DROPS } from "../planner/knowledge/mobs.js";
import type { Goal } from "../planner/types.js";
import { huntableCounts } from "../skills/hunting.js";
import { isCraftedBlockName } from "../skills/structure-guard.js";
import { loadJson, memoryFileFor, saveJsonAtomic } from "../state/persist.js";
import { pickApples } from "./apples.js";
import { boundsExclude } from "./bounds.js";
import { pickBerries } from "./berries.js";
import { SOFT_RADIUS } from "./group.js";
import { runItemChore } from "./item-chore.js";
import { COOKED, FOOD_ASK } from "./needs.js";
import type { P3 } from "./types.js";

/** Blocks the bot itself leaves lying about: they don't make a place somebody's home. */
const STATION = /^(crafting_table|furnace|cobblestone|torch|wall_torch)$/;
const BASE_POI = /base|home|house|bed|farm|storage|chest|barrel|shrine|village/i;
const BUILT_SCAN = 48;
const FURNACE_SCAN = 32;
const HUNT_RADIUS = 48;
/** Pieces of meat to bring back from one trip. */
const MEALS = 4;
const SOLID_ABOVE = 6;
const UNDERGROUND_RECHECK_MS = 5_000;
const MAX_OWN = 20;

const cell = (p: { x: number; y: number; z: number }): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

/** Several solid blocks overhead: in a cave or a mine, not merely indoors. */
export function deepUnder(bot: Bot, p: P3): boolean {
  let n = 0;
  for (let y = Math.floor(p.y) + 2; y < Math.floor(p.y) + 40; y++) {
    const b = bot.blockAt(new Vec3(Math.floor(p.x), y, Math.floor(p.z)), false);
    if (!b) break;
    if (b.boundingBox === "block" && !b.name.endsWith("_leaves") && ++n >= SOLID_ABOVE) return true;
  }
  return false;
}

export class ItemWorker {
  private readonly file: string;
  private own: string[];

  /** `username` is passed in: `bot.username` isn't set until the login completes. */
  constructor(private readonly bot: Bot, username: string) {
    this.file = memoryFileFor(username, "role-stations.json");
    this.own = loadJson<string[]>(this.file) ?? [];
  }

  private furnaces(): Vec3[] {
    const id = this.bot.registry.blocksByName["furnace"]?.id;
    return id === undefined ? [] : this.bot.findBlocks({ matching: id, maxDistance: FURNACE_SCAN, count: 32 });
  }

  /** `smelt` takes the nearest furnace and empties its output first: only fine when every furnace around is the bot's own. */
  private foreignFurnace(): Vec3 | undefined {
    return this.furnaces().find((p) => !this.own.includes(cell(p)));
  }

  async run(goals: Goal[], members: () => readonly P3[], ctx: ChoreRunContext): Promise<StepResult> {
    return this.pursue(goals, await this.bounds(members), ctx);
  }

  /** Hunt something and cook it; eaten raw when hungry (or when cooking doesn't work out here). Then berries; apples from oak leaves (slow) only with `apples`. */
  async feed(members: () => readonly P3[], ctx: ChoreRunContext, apples = false): Promise<StepResult> {
    const bot = this.bot;
    const exclude = await this.bounds(members);
    const animals = Object.entries(huntableCounts(bot, HUNT_RADIUS, exclude)).sort((a, b) => a[1].nearest - b[1].nearest);
    const held = (item: string): number => itemCount(bot, item);
    let last: StepResult = { ok: false, failure: { kind: "no_source", step: { op: "hunt", item: "beef", count: 1, mobs: animals.map(([m]) => m) }, detail: "no animals that may be hunted near the group, and no berries", attempts: 1 } };
    for (const [mob, { count }] of animals) {
      const raw = Object.keys(COOKED).find((i) => HUNT_DROPS[i]?.includes(mob));
      if (!raw || ctx.signal.aborted) continue;
      const n = Math.min(MEALS, count); // every one drops at least one piece (rabbits: usually)
      if (bot.food > FOOD_ASK) {
        last = await this.pursue([{ item: COOKED[raw]!, count: held(COOKED[raw]!) + n }], exclude, ctx);
        if (last.ok || held(raw) > 0) return { ok: true, detail: last.ok ? last.detail : `got ${held(raw)} raw ${raw}` };
      }
      last = await this.pursue([{ item: raw, count: held(raw) + n }], exclude, ctx);
      if (last.ok || held(raw) > 0) return { ok: true, detail: `got ${held(raw)} raw ${raw}` };
    }
    const stopped = (): boolean => ctx.signal.aborted || Date.now() > ctx.deadline;
    const berries = stopped() ? 0 : await pickBerries(bot, exclude, stopped);
    if (berries > 0) return { ok: true, detail: `picked ${berries} berries` };
    const found = apples && !stopped() ? await pickApples(bot, exclude, stopped) : 0;
    return found > 0 ? { ok: true, detail: `found ${found} apple(s)` } : last;
  }

  private async bounds(members: () => readonly P3[]): Promise<ExcludeFn> {
    const bot = this.bot;
    const world = await readWorldKnowledge(bot.username).catch(() => null);
    const bases: P3[] = [
      ...(world?.pois ?? []).filter((p) => BASE_POI.test(p.type)).map((p) => p.position),
      ...(world?.containers ?? []).map((c) => c.position),
    ];
    const built = bot.findBlocks({
      matching: (b: { name: string }) => isCraftedBlockName(b.name) && !STATION.test(b.name),
      maxDistance: BUILT_SCAN,
      count: 2_000,
    } as unknown as Parameters<Bot["findBlocks"]>[0]);
    let deep = { at: 0, value: false };
    const underground = (): boolean => {
      if (Date.now() - deep.at > UNDERGROUND_RECHECK_MS) deep = { at: Date.now(), value: members().some((m) => deepUnder(bot, m)) };
      return deep.value;
    };
    return boundsExclude({
      members,
      radius: SOFT_RADIUS,
      bases,
      built,
      underground,
      nameAt: (x, y, z) => bot.blockAt(new Vec3(x, y, z), false)?.name ?? null,
    });
  }

  private pursue(goals: Goal[], exclude: ExcludeFn, ctx: ChoreRunContext): Promise<StepResult> {
    const bot = this.bot;
    const execute = createStepExecutor(bot);
    let before = new Set<string>();
    return runItemChore(
      {
        buildView: (g, ex) => buildWorldView(bot, g, undefined, ex, () => ctx.signal.aborted),
        plan: planGoals,
        execute: (step, sctx) => {
          if (step.op === "place_station" && step.block === "furnace") before = new Set(this.furnaces().map(cell));
          return execute(step, sctx);
        },
        countItem: (item) => itemCount(bot, item),
        totalItems: () => bot.inventory.items().reduce((n, it) => n + it.count, 0),
        veto: (plan) => (plan.steps.some((s) => s.op === "smelt") && this.foreignFurnace() ? "the furnace here isn't mine to use" : null),
        onStep: (step, ok) => {
          if (!ok || step.op !== "place_station" || step.block !== "furnace") return;
          const mine = this.furnaces().map(cell).filter((c) => !before.has(c));
          if (mine.length === 0) return;
          this.own = [...this.own, ...mine].slice(-MAX_OWN);
          saveJsonAtomic(this.file, this.own);
        },
      },
      goals,
      exclude,
      SOFT_RADIUS + 16, // measured from the bot; the leash itself is in `exclude`
      ctx,
    );
  }
}
