/** Bot-bound half of the miner's chores: digging, the way down and back up, and emptying its bag at home. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { touchesLiquid } from "../../jobs/exhausted.js";
import { Explorer } from "../../jobs/explore.js";
import type { ChoreRunContext, ChoreWork } from "../../jobs/runner.js";
import { itemCount } from "../../jobs/steps/util.js";
import type { StepResult } from "../../jobs/types.js";
import { inventoryTotals } from "../../jobs/world-view.js";
import { addPoi } from "../../memory/world-knowledge.js";
import { isContainerName } from "../../skills/containers.js";
import { runSkill } from "../../skills/harness.js";
import { navigate } from "../../skills/navigation.js";
import { getBotState } from "../../state/index.js";
import { isCraftedBlockName } from "../../skills/structure-guard.js";
import { isFood } from "../../skills/survival.js";
import { mineBlocks, placeBlock } from "../../skills/world.js";
import type { ItemWorker, RoamOptions } from "../item-work.js";
import { fail, ok } from "../result.js";
import { findFood } from "../site/food.js";
import { spendNight } from "../site/night.js";
import { groundSpots, MAX_CHESTS, nameAt, placeAt, storeAway } from "../site/store.js";
import { flatDist, stoppedFn, travelTo } from "../site/travel.js";
import type { Chore, P3 } from "../types.js";
import { pickUp, tidy } from "../work.js";
import { awayFrom, besideTrail, blocked, face, floors, gallery, left, nearestPoint, nextTask, openMine, right, stepped, switchLevel, trail, visibleVein, wantedLevel, type Dir, type Mine } from "./branch.js";
import { FOOD_FRESH, haulOf, STRETCH_MS, type MinerState } from "./needs.js";

const { goals } = pathfinderPkg;

const MIN = 60_000;
/** A chest this close to the spot the player named is where the ores go. */
export const HOME_RADIUS = 6;
const NIGHT_RADIUS = 16;
const ENTRANCE_MIN = 16;
const ENTRANCE_MAX = 30;
/** Keep the entrance this far from anything built, from water, and from entrances it gave up on. */
const BUILD_CLEAR = 6;
const WATER_CLEAR = 4;
const SPENT_CLEAR = 10;
const SOIL = /^(grass_block|dirt|coarse_dirt|podzol|stone|andesite|diorite|granite|sandstone|terracotta|snow_block)$/;
/** On the trail when this near a waypoint of it. */
const ON_TRAIL = 9;
const LEG_MS = 25_000;
const TORCH_EVERY = 8;
/** Blocked twice in the same place is blocked. */
const RETRIES = 1;

const MEND_REACH = 4.5;
/** To make a floor good again. */
const FILL = ["cobblestone", "cobbled_deepslate", "dirt"];

const floor = (p: P3): P3 => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
const vec = (p: P3): Vec3 => new Vec3(p.x, p.y, p.z);

export class MinerWork {
  constructor(
    private readonly bot: Bot,
    private readonly username: string,
    private readonly items: ItemWorker,
    private readonly state: () => MinerState,
    private readonly save: () => void,
  ) {}

  private roam(): RoamOptions {
    const { home } = this.state();
    return { keepOff: home ? [home] : [], explore: "surface" };
  }

  work(chore: Chore): ChoreWork {
    const { home } = this.state();
    const job = (maxMs: number, run: ChoreWork["run"]): ChoreWork => ({
      maxMs,
      run: (ctx) => {
        // the stop that ended the last chore must not end this one
        getBotState(this.username)?.cancellation.begin();
        return run(ctx);
      },
    });
    switch (chore.kind) {
      case "pickup":
        return job(25_000, (ctx) => pickUp(this.bot, chore.at, ctx));
      case "tidy":
        return job(25_000, (ctx) => tidy(this.bot, chore.drops, [], ctx));
      case "night":
        return job(12 * MIN, async (ctx) => {
          if (home) await travelTo(this.bot, home, 6, "home", ctx);
          return ctx.signal.aborted ? fail("cancelled", "stopped") : spendNight(this.bot, home ?? this.bot.entity.position, NIGHT_RADIUS, ctx);
        });
      case "food":
        return job(8 * MIN, (ctx) => findFood(this.bot, this.items, this.roam(), ctx, this.bot.food >= FOOD_FRESH ? 0 : undefined)); // well fed: daylight is better spent digging
      case "home":
        return job(12 * MIN, (ctx) => this.goHome(ctx));
      case "store":
        return job(8 * MIN, (ctx) => this.store(ctx));
      case "mine":
        return job(STRETCH_MS + 5 * MIN, (ctx) => this.mine(ctx));
      default:
        return job(12 * MIN, (ctx) => this.items.roam(chore.goals ?? [], ctx, this.roam()));
    }
  }

  // ── home ──────────────────────────────────────────────────────────────

  async goHome(ctx: ChoreRunContext): Promise<StepResult> {
    const { home, mine } = this.state();
    if (!home) return fail("no_site", "no home yet");
    if (mine) await this.climb(mine, ctx);
    if (ctx.signal.aborted) return fail("cancelled", "stopped");
    return travelTo(this.bot, home, 3, "home", ctx);
  }

  /** Back along its own tunnels to the entrance; does nothing when it isn't in them. */
  private async climb(mine: Mine, ctx: ChoreRunContext): Promise<void> {
    const way = trail(mine);
    const { i, dist } = await this.rejoin(way, ctx);
    if (i <= 0 || dist > ON_TRAIL) return;
    ctx.progress("on the way up");
    if (!(await this.follow(way.slice(0, i + 1).reverse(), ctx)) && !ctx.signal.aborted) console.log(`[${this.username}] miner: couldn't follow my tunnel out, at ${this.bot.entity.position.floored()}`);
  }

  /** Where on its trail the bot is; out of a side branch first, or it would leave the mine just to come in again by the entrance. */
  private async rejoin(way: readonly P3[], ctx: ChoreRunContext): Promise<{ i: number; dist: number }> {
    const at = nearestPoint(way, this.bot.entity.position);
    const to = at.dist > ON_TRAIL ? besideTrail(way, this.bot.entity.position) : null;
    if (!to) return at;
    await this.follow([to], ctx);
    return nearestPoint(way, this.bot.entity.position);
  }

  /** Puts back the floor of its tunnel where some is missing within reach: one gap in the stairs is a step it can't climb. */
  private async mend(way: ReadonlySet<string>, stopped: () => boolean): Promise<void> {
    const { bot } = this;
    const gaps = [...way]
      .map((k) => k.split(",").map(Number) as [number, number, number])
      .map(([x, y, z]) => ({ x, y, z }))
      .filter((p) => bot.entity.position.distanceTo(vec(p).offset(0.5, 0.5, 0.5)) <= MEND_REACH && /^(cave_)?air$/.test(nameAt(bot, p) ?? ""))
      .sort((a, b) => bot.entity.position.distanceTo(vec(a)) - bot.entity.position.distanceTo(vec(b)));
    for (const p of gaps) {
      const type = FILL.find((f) => itemCount(bot, f) > 0);
      if (!type || stopped()) return;
      await placeBlock(bot, { type, position: p });
    }
  }

  /** From waypoint to waypoint. False when it gets stuck: two in a row that can't be reached. */
  private async follow(points: readonly P3[], ctx: ChoreRunContext): Promise<boolean> {
    const stopped = stoppedFn(this.bot, ctx);
    const { mine } = this.state();
    const way = mine ? floors(mine) : new Set<string>();
    let bad = 0;
    for (const p of points) {
      if (stopped()) return false;
      const walk = async (): Promise<boolean> => (await navigate(this.bot, new goals.GoalNear(p.x, p.y, p.z, 1), { label: "my tunnel", target: vec(p), timeoutMs: LEG_MS, escape: "none" })).ok;
      let there = await walk();
      if (!there && !stopped()) {
        await this.mend(way, stopped);
        there = !stopped() && (await walk());
      }
      bad = there ? 0 : bad + 1;
      if (bad >= 2) return false;
    }
    return bad === 0;
  }

  /** Chests to use: whatever stands at home, then its own. */
  private chests(): P3[] {
    const { home, chests } = this.state();
    if (!home) return [];
    const near = this.bot
      .findBlocks({ point: vec(floor(home)), matching: ((b: { name: string }) => isContainerName(b.name)) as never, maxDistance: HOME_RADIUS, count: MAX_CHESTS })
      .map((p) => ({ x: p.x, y: p.y, z: p.z }));
    return [...near, ...chests.filter((c) => !near.some((n) => n.x === c.x && n.y === c.y && n.z === c.z))].slice(0, MAX_CHESTS);
  }

  private store(ctx: ChoreRunContext): Promise<StepResult> {
    const s = this.state();
    const home = floor(s.home!);
    const doors = this.bot.findBlocks({ point: vec(home), matching: ((b: { name: string }) => /_(door|gate)$/.test(b.name)) as never, maxDistance: 12, count: 16 });
    return storeAway(this.bot, this.items, {
      haul: () => haulOf(inventoryTotals(this.bot.inventory.slots), isFood),
      chests: () => this.chests(),
      onChest: (p) => {
        s.chests.push(p);
        this.save();
      },
      onGone: (p) => {
        s.chests = s.chests.filter((c) => c.x !== p.x || c.y !== p.y || c.z !== p.z);
        this.save();
      },
      // never in front of a door
      spots: () => groundSpots(this.bot, home, 1, 8, (x, z) => doors.some((d) => Math.abs(d.x - x) <= 1 && Math.abs(d.z - z) <= 1)),
      what: "home",
      roam: this.roam(),
    }, ctx);
  }

  // ── the mine ──────────────────────────────────────────────────────────

  private hasIronPick = (): boolean => this.bot.inventory.items().some((i) => /^(iron|diamond|netherite)_pickaxe$/.test(i.name));

  /** Natural open ground a short walk from home, clear of buildings and water. */
  private findEntrance(): P3 | null {
    const { bot } = this;
    const s = this.state();
    const home = floor(s.home!);
    const find = (test: (n: string) => boolean): Vec3[] =>
      bot.findBlocks({ point: vec(home), matching: ((b: { name: string }) => test(b.name)) as never, maxDistance: ENTRANCE_MAX + BUILD_CLEAR + 4, count: 2_000 });
    const built = find((n) => isCraftedBlockName(n) || n === "farmland");
    const wet = find((n) => n === "water" || n === "lava");
    const spots = groundSpots(bot, home, ENTRANCE_MIN, ENTRANCE_MAX, (x, z) =>
      built.some((p) => flatDist(p, { x, z }) < BUILD_CLEAR) || wet.some((p) => flatDist(p, { x, z }) < WATER_CLEAR) || s.spent.some((p) => flatDist(p, { x, z }) < SPENT_CLEAR));
    return spots.find((p) => SOIL.test(nameAt(bot, { x: p.x, y: p.y - 1, z: p.z }) ?? "")) ?? null;
  }

  private async mine(ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const s = this.state();
    if (!s.home) return fail("no_site", "no home yet");
    if (!s.mine) {
      const back = await travelTo(bot, s.home, 6, "home", ctx);
      if (!back.ok) return back;
      const at = this.findEntrance();
      if (!at) return fail("no_site", "no open ground for a mine near home");
      s.mine = openMine(floor(at), awayFrom(s.home, at), this.hasIronPick());
      this.save();
      await addPoi(this.username, { type: "mine_entrance", name: "my mine", position: floor(at), source: "auto" }).catch(() => {});
      console.log(`[${this.username}] miner: new mine at ${at.x}, ${at.y}, ${at.z}, going to y ${s.mine.level}`);
    }
    const mine = s.mine;
    switchLevel(mine, wantedLevel(mine.entrance, this.hasIronPick()));
    this.save();
    const down = await this.descend(mine, ctx);
    if (!down.ok) return down;
    let out: StepResult = fail("internal", "digging did not run");
    await runSkill(bot, "explore", { kind: "mine" }, async () => {
      out = await this.dig(mine, ctx);
      return { ok: out.ok, message: out.ok ? "dug" : out.failure.detail };
    }, { watchdogMs: null });
    return out;
  }

  /** To the end of the tunnels, from wherever it is. */
  private async descend(mine: Mine, ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const way = trail(mine);
    let { i, dist } = await this.rejoin(way, ctx);
    if (ctx.signal.aborted) return fail("cancelled", "stopped");
    if (dist > ON_TRAIL) {
      const r = await travelTo(bot, mine.entrance, 1, "my mine", ctx);
      if (!r.ok) return r;
      i = 0;
    }
    ctx.progress("walking down my mine");
    const done = await this.follow(way.slice(Math.max(0, i)), ctx);
    if (ctx.signal.aborted) return fail("cancelled", "stopped");
    return done ? ok("at the face") : fail("unreachable", "can't get to the end of my tunnel");
  }

  private async stand(p: P3): Promise<boolean> {
    const at = floor(this.bot.entity.position);
    if (at.x === p.x && at.y === p.y && at.z === p.z) return true;
    const r = await navigate(this.bot, new goals.GoalBlock(p.x, p.y, p.z), { label: "my tunnel", target: vec(p), timeoutMs: LEG_MS, escape: "none" });
    return r.ok;
  }

  private async dig(mine: Mine, ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const stopped = stoppedFn(bot, ctx);
    const until = Math.min(Date.now() + STRETCH_MS, ctx.deadline - 30_000);
    const ex = new Explorer(bot, [], { signal: ctx.signal, jobId: ctx.jobId, radius: 0, baseline: 0 });
    let steps = 0;
    let ore = 0;
    let retry = 0;
    while (!stopped() && Date.now() < until) {
      const task = nextTask(mine);
      if (task.kind === "spent") {
        this.state().spent.push(mine.entrance);
        this.state().mine = null;
        this.save();
        return fail("no_source", "this mine is dug out, or there is water or lava every way");
      }
      // after a branch the face is back at the main tunnel
      const at = face(mine);
      const me = floor(bot.entity.position);
      if (!(await this.stand(at))) {
        const back = await this.descend(mine, ctx);
        if (!back.ok) return back;
        if (!(await this.stand(at))) return stopped() ? fail("cancelled", "stopped") : fail("unreachable", "can't get to the end of my tunnel");
      }
      ctx.progress(task.kind === "stairs" ? `digging down, at y ${me.y}` : `mining at y ${at.y}`);
      const from = floor(bot.entity.position);
      const r = await this.step(ex, task.dir, task.kind === "stairs");
      if (stopped()) break;
      if (!r.ok) {
        // gravel still falling, a bat in the way: once more before calling it blocked
        if (retry++ < RETRIES) continue;
        retry = 0;
        console.log(`[${this.username}] miner: ${task.kind} blocked at ${from.x}, ${from.y}, ${from.z}: ${r.reason}`);
        blocked(mine, task, from);
        this.save();
        continue;
      }
      retry = 0;
      steps++;
      const here = floor(bot.entity.position);
      stepped(mine, task, here, r.dir);
      this.save();
      const got = await this.takeOre(mine, here, ctx);
      if (got === null) return stopped() ? fail("cancelled", "stopped") : fail("unreachable", "can't get back into my tunnel after digging out some ore");
      ore += got;
      if (steps % TORCH_EVERY === 0 && !stopped() && itemCount(bot, "torch") > 0) await placeAt(bot, "torch", [from], ctx);
    }
    if (ctx.signal.aborted) return fail("cancelled", "stopped");
    if (stopped()) return fail("cancelled", "told to stop");
    return ok(`dug ${steps} steps at y ${gallery(mine).leg?.from.y ?? Math.floor(bot.entity.position.y)}, ${ore} ore`);
  }

  /** Stairs may turn left or right, never back: that would cut away the steps above. */
  private async step(ex: Explorer, dir: Dir, down: boolean): Promise<{ ok: true; dir: Dir } | { ok: false; reason: string }> {
    const first = await ex.step(dir, down, false);
    if (first.ok || !down) return first;
    for (const d of [left(dir), right(dir)]) {
      const r = await ex.step(d, true, false);
      if (r.ok) return r;
    }
    return first;
  }

  /** Ore showing in the walls here, with its vein; then back into the tunnel, with its floor made good. Null: it can't get back. */
  private async takeOre(mine: Mine, here: P3, ctx: ChoreRunContext): Promise<number | null> {
    const { bot } = this;
    const stopped = stoppedFn(bot, ctx);
    const name = (x: number, y: number, z: number): string | null => bot.blockAt(new Vec3(x, y, z), false)?.name ?? null;
    const picks = bot.inventory.items().filter((i) => i.name.endsWith("_pickaxe"));
    const way = floors(mine, here);
    const vein = visibleVein(name, here, (p) => {
      if (way.has(`${p.x},${p.y},${p.z}`)) return false;
      const b = bot.blockAt(vec(p), false);
      return !!b && picks.some((i) => b.canHarvest(i.type)) && !touchesLiquid(name, p.x, p.y, p.z);
    });
    if (vein.length === 0 || stopped()) return 0;
    const set = new Set(vein.map((p) => `${p.x},${p.y},${p.z}`));
    const types = [...new Set(vein.map((p) => name(p.x, p.y, p.z)!))];
    // the count is in items, and some ores drop a handful each
    await mineBlocks(bot, { types, maxCount: Math.min(128, vein.length * 9), maxDistance: 10, exclude: (x, y, z) => !set.has(`${x},${y},${z}`) });
    const got = vein.filter((p) => !/ore|debris|raw_/.test(name(p.x, p.y, p.z) ?? "ore")).length;
    console.log(`[${this.username}] miner: ${got}/${vein.length} ${types.join(", ")}`);
    if (stopped()) return got;
    // finding its way round in the hole it may have dug through the stairs
    for (let i = 0; i < 2 && !stopped(); i++) {
      await this.mend(way, stopped);
      if (!(await this.stand(here))) continue;
      await this.mend(way, stopped);
      return got;
    }
    return null;
  }
}
