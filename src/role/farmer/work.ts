/** Bot-bound half of the farmer's chores: finding land, working the field, the house, and looking for crops. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { orientCell } from "../../build/blueprints.js";
import { defaultPlanks, pickHoe } from "../../build/materials.js";
import { isReplaceable, isWaterName, scanColumn, type Column } from "../../build/site.js";
import { createBuildDeps } from "../../jobs/steps/build.js";
import { itemCount, tracked } from "../../jobs/steps/util.js";
import type { ChoreRunContext, ChoreWork } from "../../jobs/runner.js";
import type { StepResult } from "../../jobs/types.js";
import { inventoryTotals } from "../../jobs/world-view.js";
import { readWorldKnowledge } from "../../memory/world-knowledge.js";
import { WOOD_FAMILIES } from "../../planner/knowledge/wood.js";
import { activateBlock } from "../../skills/interaction.js";
import { pickUpNearby } from "../../skills/inventory.js";
import { navigate } from "../../skills/navigation.js";
import { isCraftedBlockName } from "../../skills/structure-guard.js";
import { mineBlocks, placeBlock } from "../../skills/world.js";
import { getBotState } from "../../state/index.js";
import type { ItemWorker, RoamOptions } from "../item-work.js";
import { fail, ok, sleepAbortable } from "../result.js";
import { findFood } from "../site/food.js";
import { housedBed, spendNight } from "../site/night.js";
import { groundSpots, nameAt, placeAt, storeAway } from "../site/store.js";
import { flatDist, stoppedFn, travelTo, walkLegs } from "../site/travel.js";
import type { Chore, P3 } from "../types.js";
import { groundIn, pickWanderSpot } from "../wander.js";
import { pickUp, tidy } from "../work.js";
import { cellTask, CROP_INFO, cropOfBlock, meansFor, onPlot, plotCentre, plotCells, plotReport, ringCells, type CellTask, type CellView, type Crop, type Plot, type PlotCell } from "./layout.js";
import { haulOf, HOUSE, type FarmerState } from "./needs.js";
import { chooseSite, HOME_RADIUS, NAMED_RADIUS } from "./site.js";

const { goals } = pathfinderPkg;

const MIN = 60_000;
const SCAN_RADIUS = 48;
/** Room for a field round every spot looked at. */
const SCAN_EXTRA = 12;
const SCAN_UP = 24;
const SCAN_DOWN = 20;
const SCAN_YIELD = 200;
/** How far to walk on when there is no good land here, and how often in one go. */
const MOVE_ON = 60;
const MOVES = 4;
/** Turns between trips, so that each goes somewhere new. */
const GOLDEN = 2.4;
const FORAY_DIST = 112;
const FORAY_HOP = 32;
const CROP_SCAN = 64;
/** Ripe plants it helps itself to per kind in a village; each is replanted. */
const VILLAGE_TAKE = 4;
/** Two villagers this close, or it is somebody's garden outside the village. */
const VILLAGER_NEAR = 32;
const BASE_KEEP = 32;
const REACH = 4.2;
const DIG_MS = 12_000;
const TREE_TRIES = 3;
const FENCE_PASSES = 3;
/** One go at the fields; then everything else gets a look in again. */
const TEND_MS = 3 * MIN;
const HOME_POI = /base|home|house/i;
const WATER_RADIUS = 64;

const vec = (p: P3): Vec3 => new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
const near = (bot: Bot, p: P3, d: number): boolean => flatDist(bot.entity.position, p) <= d;

export class FarmerWork {
  /** When it last cut a plant on a trip: what lies about then is its own doing, not a gift. */
  cutAt = 0;

  private readonly build;
  private treeTries = 0;

  constructor(
    private readonly bot: Bot,
    private readonly username: string,
    private readonly items: ItemWorker,
    private readonly state: () => FarmerState,
    private readonly save: () => void,
  ) {
    this.build = createBuildDeps(bot);
  }

  readonly view = (soil: P3): CellView => {
    const { bot } = this;
    const above = bot.blockAt(new Vec3(soil.x, soil.y + 1, soil.z), false);
    const age = above && cropOfBlock(above.name) ? Number(above.getProperties()["age"] ?? NaN) : NaN;
    return { soil: bot.blockAt(new Vec3(soil.x, soil.y, soil.z), false)?.name ?? null, above: above?.name ?? null, age: Number.isFinite(age) ? age : null };
  };

  inv = (): Record<string, number> => inventoryTotals(this.bot.inventory.slots);

  /** Is there a home by this field? Null when it is too far off to tell. */
  async homeNear(p: Plot): Promise<boolean | null> {
    const c = plotCentre(p);
    const world = await readWorldKnowledge(this.username).catch(() => null);
    if (world?.pois.some((q) => HOME_POI.test(q.type) && flatDist(q.position, c) <= HOME_RADIUS)) return true;
    if (!near(this.bot, c, 40)) return null;
    return housedBed(this.bot, c, HOME_RADIUS) !== null;
  }

  private roam(extra: Partial<RoamOptions> = {}): RoamOptions {
    const s = this.state();
    return { keepOff: [...s.plots.map(plotCentre), ...(s.house ? [s.house.origin] : [])], explore: "surface", ...extra };
  }

  work(chore: Chore): ChoreWork {
    const s = this.state();
    const home = s.plots[0] ? plotCentre(s.plots[0]) : null;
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
        return job(25_000, (ctx) => pickUp(this.bot, chore.at, ctx, "seeds"));
      case "tidy":
        return job(25_000, (ctx) => tidy(this.bot, chore.drops, [], ctx));
      case "night":
        return job(12 * MIN, async (ctx) => {
          const at = home ?? this.bot.entity.position;
          if (home) await travelTo(this.bot, home, 24, "my farm", ctx);
          return ctx.signal.aborted ? fail("cancelled", "stopped") : spendNight(this.bot, at, HOME_RADIUS, ctx);
        });
      case "food":
        return job(8 * MIN, (ctx) => findFood(this.bot, this.items, this.roam(), ctx));
      case "cook":
      case "gather":
        return job(12 * MIN, (ctx) => this.items.roam(chore.goals ?? [], ctx, this.roam({ explore: chore.key === "bucket" ? "any" : "surface" })));
      case "home":
        return job(9 * MIN, (ctx) => (home ? travelTo(this.bot, home, 10, "my farm", ctx) : Promise.resolve(ok("no farm yet"))));
      case "survey":
        return job(9 * MIN, (ctx) => this.survey(chore.at ?? null, ctx));
      case "tend":
        return job(12 * MIN, (ctx) => this.tend(ctx));
      case "store":
        return job(8 * MIN, (ctx) => this.store(ctx));
      case "house":
        return job(14 * MIN, (ctx) => this.house(ctx));
      case "furnish":
        return job(12 * MIN, (ctx) => (chore.key === "light" ? this.light(ctx) : chore.key === "bed" ? this.bed(ctx) : this.furnish(ctx)));
      case "fence":
        return job(12 * MIN, (ctx) => this.fence(ctx));
      case "forage":
        return job(9 * MIN, (ctx) => this.forage(ctx));
      default:
        return job(MIN, (ctx) => this.stroll(home, ctx));
    }
  }

  // ── land ──────────────────────────────────────────────────────────────

  private async land(centre: P3, radius: number, ctx: ChoreRunContext): Promise<(x: number, z: number) => Column | null> {
    const cols = new Map<string, Column>();
    const grid = { blockAt: (x: number, y: number, z: number) => this.bot.blockAt(new Vec3(x, y, z), false)?.name ?? null };
    const y = Math.floor(centre.y);
    let n = 0;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const x = Math.floor(centre.x) + dx;
        const z = Math.floor(centre.z) + dz;
        cols.set(`${x},${z}`, scanColumn(grid, x, z, y + SCAN_UP, y - SCAN_DOWN));
        // it is a lot of blocks: let the bot breathe
        if (++n % SCAN_YIELD === 0) await new Promise((r) => setImmediate(r));
      }
      if (ctx.signal.aborted) break;
    }
    return (x, z) => cols.get(`${x},${z}`) ?? null;
  }

  /** Somebody's building, path or field at the top of this column, or a field or house of its own. */
  private taken(column: (x: number, z: number) => Column | null): (x: number, z: number) => boolean {
    const { plots, house } = this.state();
    return (x, z) => {
      const c = column(x, z);
      const top = c?.kind === "bad" ? c.reason : c?.kind === "ground" ? c.name : "";
      return isCraftedBlockName(top) || /^(farmland|dirt_path|campfire)$/.test(top) || plots.some((p) => onPlot(p, x, z)) || (house !== null && x >= house.origin.x && x < house.origin.x + HOUSE.width && z >= house.origin.z && z < house.origin.z + HOUSE.width);
    };
  }

  private async survey(named: P3 | null, ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const s = this.state();
    getBotState(bot.username)?.cancellation.begin();
    if (named) {
      const r = await travelTo(bot, named, 6, "the spot for the field", ctx);
      if (!r.ok && !near(bot, named, 24)) return r;
    }
    const world = await readWorldKnowledge(this.username).catch(() => null);
    const pois = (world?.pois ?? []).filter((p) => HOME_POI.test(p.type)).map((p) => p.position);
    let why = "";
    for (let i = 0; i < MOVES && !ctx.signal.aborted; i++) {
      const centre = named ?? (s.plots[0] ? plotCentre(s.plots[0]) : { ...bot.entity.position });
      const radius = named ? NAMED_RADIUS : SCAN_RADIUS;
      ctx.progress("looking over the land");
      const column = await this.land(centre, radius + SCAN_EXTRA, ctx);
      if (ctx.signal.aborted) break;
      const bed = housedBed(bot, centre, SCAN_RADIUS + HOME_RADIUS);
      const r = chooseSite({
        column, centre, radius,
        taken: this.taken(column),
        homes: [...pois, ...(bed ? [bed] : [])],
        bucket: itemCount(bot, "bucket") + itemCount(bot, "water_bucket") > 0,
        named: named !== null,
      });
      if (r.ok) {
        // the spot a player picked becomes the main field; fields far from it are given up
        s.plots = named ? [r.plot, ...s.plots.filter((p) => flatDist(plotCentre(p), plotCentre(r.plot)) <= SCAN_RADIUS)] : [...s.plots, r.plot];
        if (named && s.house && flatDist(s.house.origin, plotCentre(r.plot)) > HOME_RADIUS) s.house = null;
        s.named = null;
        s.blocked = null;
        s.lit = false;
        s.fenced = false;
        this.treeTries = 0;
        this.save();
        console.log(`[${this.username}] farmer: field ${r.plot.size}x${r.plot.size} at ${r.plot.origin.x}, ${r.plot.origin.y}, ${r.plot.origin.z} (score ${Math.round(r.score)}, ${r.plot.well ? "own well" : "water there"})`);
        return ok(`field at ${r.plot.origin.x}, ${r.plot.origin.y}, ${r.plot.origin.z}`);
      }
      why = r.reason;
      if (named) {
        if (why === "trees in the way" && this.treeTries++ < TREE_TRIES && (await this.clearTrees(named))) return fail("no_site", "felled the trees there; the leaves need a moment");
        s.blocked = why;
        this.save();
        return fail("no_site", why);
      }
      if (s.plots.length > 0) break; // another field belongs next to the first one, or nowhere
      const a = s.forays++ * GOLDEN;
      this.save();
      const from = { ...bot.entity.position };
      await walkLegs(bot, { x: from.x + Math.cos(a) * MOVE_ON, y: from.y, z: from.z + Math.sin(a) * MOVE_ON }, 8, "better land", ctx);
    }
    return ctx.signal.aborted ? fail("cancelled", "stopped") : fail("no_site", `no good land here (${why})`);
  }

  private async clearTrees(at: P3): Promise<boolean> {
    const logs = WOOD_FAMILIES.filter((w) => !w.nether).map((w) => w.log);
    const r = await tracked(this.bot, "mineBlocks", { types: logs, maxCount: 32 }, () =>
      mineBlocks(this.bot, { types: logs, maxCount: 32, maxDistance: 24, exclude: (x, _y, z) => flatDist({ x, z }, at) > NAMED_RADIUS + 8 }));
    return Number((r.state as { mined?: number } | undefined)?.mined ?? 0) > 0;
  }

  // ── the field ─────────────────────────────────────────────────────────

  private async tend(ctx: ChoreRunContext): Promise<StepResult> {
    const stopped = stoppedFn(this.bot, ctx);
    const until = Date.now() + TEND_MS;
    let did = 0;
    let missed = 0;
    for (const plot of [...this.state().plots]) {
      const c = plotCentre(plot);
      const r = await travelTo(this.bot, c, plot.size, "my field", ctx);
      if (!r.ok) return r;
      if (this.inv()["bucket"] && !this.inv()["water_bucket"] && plotReport(plot, this.view, this.inv())?.dry) {
        const f = await this.fillBucket(c, ctx);
        if (!f.ok) console.log(`[${this.username}] farmer: ${f.failure.detail}`);
      }
      const bad = new Set<string>();
      for (let pass = 0; pass < 4 && !stopped() && Date.now() < until; pass++) {
        const n = await this.tendOnce(plot, bad, ctx);
        did += n;
        if (n === 0) break;
      }
      missed += bad.size;
      if (stopped()) return fail("cancelled", "stopped");
    }
    return did === 0 && missed > 0 ? fail("unreachable", `couldn't do anything on the field (${missed} cells failed)`) : ok(`${did} things done on the field`);
  }

  /** One walk over the field, row by row. Returns how many cells got what they needed. */
  private async tendOnce(plot: Plot, bad: Set<string>, ctx: ChoreRunContext): Promise<number> {
    const stopped = stoppedFn(this.bot, ctx);
    const cells = plotCells(plot);
    let did = 0;
    for (let i = 0; i < cells.length && !stopped(); i += plot.size) {
      const row = cells.slice(i, i + plot.size);
      await tracked(this.bot, "tend", { row: i / plot.size }, async () => {
        // twice over the row: what gets harvested or tilled on the way out is planted on the way back
        for (let again = 0; again < 3 && !stopped(); again++) {
          const m = meansFor(plot, this.view, this.inv());
          const todo = (again % 2 === 0 ? row : [...row].reverse())
            .map((c) => ({ c, t: cellTask(c, this.view(c.at), m) }))
            .filter((x): x is { c: PlotCell; t: CellTask } => x.t !== null && !bad.has(key(x.t)));
          if (todo.length === 0) break;
          let cut = 0;
          for (const { c } of todo) {
            if (stopped()) break;
            // look again: the bag and the row have changed since
            const t = cellTask(c, this.view(c.at), { ...m, dirt: itemCount(this.bot, "dirt") > 0 });
            if (!t || (t.op === "plant" && t.crop && itemCount(this.bot, CROP_INFO[t.crop].seed) === 0)) continue;
            if (t.op === "water" && !this.levelAround(plot)) continue;
            if (await this.perform(t, stopped)) {
              did++;
              if (t.op === "harvest" || t.op === "fruit") cut++;
            } else if (!stopped()) {
              bad.add(key(t));
              console.log(`[${this.username}] farmer: couldn't ${t.op}${t.crop ? ` ${t.crop}` : ""} at ${t.at.x}, ${t.at.y}, ${t.at.z} (${nameAt(this.bot, t.at)})`);
            }
          }
          if (cut > 0 && !stopped()) await pickUpNearby(this.bot, { maxDist: Math.min(12, plot.size + 2) });
        }
        return { ok: true, message: "row done" };
      });
    }
    return did;
  }

  /** The well may only be filled once there is ground on all sides of it. */
  private levelAround(plot: Plot): boolean {
    const mid = Math.floor(plot.size / 2);
    const at = { x: plot.origin.x + mid, y: plot.origin.y, z: plot.origin.z + mid };
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => this.bot.blockAt(new Vec3(at.x + dx!, at.y, at.z + dz!), false)?.boundingBox === "block") && this.bot.blockAt(new Vec3(at.x, at.y - 1, at.z), false)?.boundingBox === "block";
  }

  private async reach(p: P3): Promise<boolean> {
    const { bot } = this;
    const eye = bot.entity.position.offset(0, 1.62, 0);
    if (eye.distanceTo(new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5)) <= REACH) return true;
    const r = await navigate(bot, new goals.GoalNear(p.x, p.y, p.z, 2), { label: "the field", target: vec(p), timeoutMs: 20_000, escape: "none" });
    return r.ok;
  }

  private async until(done: () => boolean, ms = 1_500): Promise<boolean> {
    for (let t = 0; t < ms; t += 60) {
      if (done()) return true;
      await new Promise((r) => setTimeout(r, 60));
    }
    return done();
  }

  private async dig(p: P3): Promise<boolean> {
    const { bot } = this;
    const b = bot.blockAt(vec(p));
    if (!b || isReplaceable(b.name) && b.name === "air") return true;
    if (!(await this.reach(p))) return false;
    const tool = (bot as Bot & { pathfinder?: { bestHarvestTool?(b: unknown): { type: number } | null } }).pathfinder?.bestHarvestTool?.(b);
    if (tool && !cropOfBlock(b.name) && bot.heldItem?.type !== tool.type) await bot.equip(tool.type, "hand").catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        bot.dig(b, true),
        new Promise((_, rej) => {
          timer = setTimeout(() => {
            bot.stopDigging();
            rej(new Error("dig timeout"));
          }, DIG_MS);
        }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
    return this.until(() => nameAt(bot, p) !== b.name);
  }

  private async perform(t: CellTask, stopped: () => boolean): Promise<boolean> {
    const { bot } = this;
    const p = t.at;
    const up = { x: p.x, y: p.y + 1, z: p.z };
    switch (t.op) {
      case "clear":
      case "dig":
      case "harvest":
      case "fruit":
        return this.dig(p);
      case "fill":
        return (await placeBlock(bot, { type: "dirt", position: p })).ok;
      case "till": {
        const hoe = pickHoe(this.inv());
        if (!hoe || !(await this.reach(p))) return false;
        for (let i = 0; i < 2 && !stopped(); i++) {
          const r = await activateBlock(bot, { position: p, with: hoe });
          if (r.ok && (await this.until(() => /^(farmland|dirt)$/.test(nameAt(bot, p) ?? "")))) return true; // coarse dirt takes two goes
        }
        return false;
      }
      case "plant": {
        const seed = CROP_INFO[t.crop!].seed;
        if (!(await this.reach(p))) return false;
        for (let i = 0; i < 2 && !stopped(); i++) {
          const r = await activateBlock(bot, { position: p, with: seed });
          if (r.ok && (await this.until(() => cropOfBlock(nameAt(bot, up)) !== null))) return true;
        }
        return false;
      }
      case "water": {
        await navigate(bot, new goals.GoalBlock(p.x, p.y + 1, p.z + 1), { label: "beside the well", target: vec(up), timeoutMs: 20_000, escape: "none" });
        if (nameAt(bot, p) !== "air" && !(await this.dig(p))) return false;
        for (let i = 0; i < 2 && !stopped(); i++) {
          const r = await activateBlock(bot, { position: { x: p.x, y: p.y - 1, z: p.z }, with: "water_bucket" });
          if (r.ok && (await this.until(() => isWaterName(nameAt(bot, p) ?? ""), 2_000))) return true;
        }
        return false;
      }
    }
  }

  /** Fill the bucket at a stretch of open water that won't miss it. */
  private async fillBucket(from: P3, ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const stopped = stoppedFn(bot, ctx);
    const id = bot.registry.blocksByName["water"]!.id;
    const isSource = (p: Vec3): boolean => {
      const b = bot.blockAt(p, false);
      return b?.name === "water" && Number(b.getProperties()["level"] ?? 0) === 0;
    };
    const spots = bot
      .findBlocks({ point: vec(from), matching: id, maxDistance: WATER_RADIUS, count: 512 })
      .filter((p) => isSource(p) && nameAt(bot, p.offset(0, 1, 0)) === "air" && [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => isSource(p.offset(dx!, 0, dz!))).length >= 2)
      .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
    if (spots.length === 0) return fail("no_source", `no open water within ${WATER_RADIUS} blocks of my field`);
    for (const p of spots.filter((_, i) => i % Math.max(1, Math.floor(spots.length / 4)) === 0).slice(0, 4)) {
      if (stopped()) return fail("cancelled", "stopped");
      const r = await travelTo(bot, p, 3, "some water", ctx);
      if (!r.ok) continue;
      await tracked(bot, "activateBlock", { position: p, with: "bucket" }, () => activateBlock(bot, { position: p, with: "bucket" }));
      if (await this.until(() => itemCount(bot, "water_bucket") > 0, 2_000)) return travelTo(bot, from, 6, "my field", ctx);
    }
    return fail("internal", "couldn't fill the bucket");
  }

  // ── stores, lights, fence ─────────────────────────────────────────────

  private avoidFields = (margin: number) => (x: number, z: number): boolean => this.state().plots.some((p) => onPlot(p, x, z, margin));

  private store(ctx: ChoreRunContext): Promise<StepResult> {
    const s = this.state();
    const by = plotCentre(s.plots[0]!);
    return storeAway(this.bot, this.items, {
      haul: () => haulOf(this.inv()),
      chests: () => s.chests,
      onChest: (p) => {
        s.chests.push(p);
        this.save();
      },
      onGone: (p) => {
        s.chests = s.chests.filter((c) => c !== p);
        this.save();
      },
      spots: () => groundSpots(this.bot, by, 6, 16, this.avoidFields(2)),
      what: "my field",
      roam: this.roam(),
    }, ctx);
  }

  private async light(ctx: ChoreRunContext): Promise<StepResult> {
    const s = this.state();
    const at = (p: Vec3) => this.bot.blockAt(p, false);
    let lit = 0;
    for (const plot of s.plots) {
      const r = await travelTo(this.bot, plotCentre(plot), plot.size + 4, "my field", ctx);
      if (!r.ok) return r;
      const ring = ringCells(plot, 2);
      // corners and the middle of every side
      const w = plot.size + 3;
      const d = plot.size + 5;
      const picks = [0, Math.floor(w / 2), w, w + Math.floor(d / 2), w + d, w + d + Math.floor(w / 2), 2 * w + d, 2 * w + d + Math.floor(d / 2)];
      for (const i of picks) {
        const c = ring[i % ring.length]!;
        const feet = groundIn(at, c.x, plot.origin.y + 1, c.z);
        if (ctx.signal.aborted) return fail("cancelled", "stopped");
        if (!feet || Math.abs(feet.y - plot.origin.y - 1) > 3) continue;
        if (nameAt(this.bot, feet) === "torch" || (itemCount(this.bot, "torch") > 0 && (await placeAt(this.bot, "torch", [feet], ctx)))) lit++;
      }
    }
    if (lit < 3) return fail("no_site", "nowhere to put the torches");
    s.lit = true;
    this.save();
    return ok(`${lit} torches round the field`);
  }

  private wood(): string {
    const { bot } = this;
    const inv = this.inv();
    const planks = defaultPlanks(inv);
    if ((inv[planks] ?? 0) >= 8) return planks;
    const held = WOOD_FAMILIES.filter((w) => !w.nether && (inv[w.log] ?? 0) > 0).sort((a, b) => inv[b.log]! - inv[a.log]!)[0];
    if (held) return held.planks;
    const ids = WOOD_FAMILIES.filter((w) => !w.nether).flatMap((w) => bot.registry.blocksByName[w.log]?.id ?? []);
    const tree = bot.findBlock({ matching: ids, maxDistance: 64 })?.name;
    return WOOD_FAMILIES.find((w) => w.log === tree)?.planks ?? "oak_planks";
  }

  private async fence(ctx: ChoreRunContext): Promise<StepResult> {
    const s = this.state();
    const { bot } = this;
    const wood = this.wood().replace(/_planks$/, "");
    const at = (p: Vec3) => bot.blockAt(p, false);
    const isFence = (p: P3): boolean => /_(fence|fence_gate)$/.test(nameAt(bot, p) ?? "");
    for (const plot of s.plots) {
      const r = await travelTo(bot, plotCentre(plot), plot.size + 4, "my field", ctx);
      if (!r.ok) return r;
      const gate = { x: plot.origin.x + Math.floor(plot.size / 2), z: plot.origin.z + plot.size + 1 };
      const all = ringCells(plot, 1).map((c) => ({ ...c, y: groundIn(at, c.x, plot.origin.y + 1, c.z)?.y ?? null }));
      const open = all.filter((c): c is { x: number; y: number; z: number } => c.y !== null && Math.abs(c.y - plot.origin.y - 1) <= 2);
      const posts = open.filter((c) => c.x !== gate.x || c.z !== gate.z);
      const way = open.find((c) => c.x === gate.x && c.z === gate.z);
      const kinds = (re: RegExp): string | undefined => bot.inventory.items().find((i) => re.test(i.name))?.name;
      if (posts.length > 0 || way) {
        const type = kinds(/_fence$/) ?? `${wood}_fence`;
        const got = await this.items.roam([...(posts.length > 0 ? [{ item: type, count: posts.length }] : []), ...(way && !kinds(/_fence_gate$/) ? [{ item: `${wood}_fence_gate`, count: 1 }] : [])], ctx, this.roam());
        if (!got.ok) return got;
        // the way in first: it must never fence itself out
        if (way) {
          await travelTo(bot, { x: way.x, y: way.y, z: way.z + 2 }, 1, "the gate", ctx);
          if (!(await placeAt(bot, kinds(/_fence_gate$/) ?? "", [way], ctx))) return fail("internal", "couldn't put the gate in");
        }
        const mid = plotCentre(plot);
        for (let pass = 0; pass < FENCE_PASSES; pass++) {
          for (const p of posts.filter((c) => !isFence(c))) {
            if (ctx.signal.aborted) return fail("cancelled", "stopped");
            if (pass > 0) {
              // it was standing on that very spot: step outside first
              const [dx, dz] = [p.x + 0.5 - mid.x, p.z + 0.5 - mid.z];
              const out = Math.abs(dx) > Math.abs(dz) ? { x: p.x + 2 * Math.sign(dx), z: p.z } : { x: p.x, z: p.z + 2 * Math.sign(dz) };
              await navigate(bot, new goals.GoalNearXZ(out.x, out.z, 0.8), { label: "outside the fence", target: new Vec3(out.x, p.y, out.z), timeoutMs: 15_000, escape: "none" });
            }
            await placeAt(bot, type, [p], ctx);
          }
        }
      }
      if (posts.some((p) => !isFence(p))) return fail("build_incomplete", "the fence has gaps");
    }
    s.fenced = true;
    this.save();
    return ok("fenced in the field");
  }

  // ── the house ─────────────────────────────────────────────────────────

  private async house(ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const s = this.state();
    const centre = plotCentre(s.plots[0]!);
    const wall = s.house?.wall ?? this.wood();
    const spec = {
      blueprint: "house" as const,
      params: { ...HOUSE, wall, roof: wall },
      anchor: vec(centre),
      avoid: s.plots.flatMap((p) => ringCells(p, 2).map((c) => ({ x: c.x, y: p.origin.y, z: c.z }))),
    };
    for (let round = 0; round < 3; round++) {
      const there = await travelTo(bot, s.house?.origin ?? centre, 12, "the house", ctx);
      if (!there.ok) return there;
      const prep = await this.build.prepare(spec, s.house ? { origin: vec(s.house.origin), facing: s.house.facing } : null, s.scaffolds);
      if (!prep.ok) return fail(prep.kind, prep.detail);
      if (!s.house) {
        s.house = { origin: { ...prep.origin }, facing: prep.facing, wall, built: false, furnished: false, bed: false };
        this.save();
      }
      if (prep.missing.length > 0) {
        const inv = this.inv();
        const got = await this.items.roam(prep.missing.map((m) => ({ item: m.item, count: (inv[m.item] ?? 0) + (m.count ?? 1) })), ctx, this.roam());
        if (!got.ok) return got;
        continue; // back to the site, and look again
      }
      getBotState(bot.username)?.cancellation.begin();
      const out = await this.build.run(prep, {
        signal: ctx.signal, jobId: ctx.jobId, radius: 32, baseline: 0, record: ctx.record, scaffolds: s.scaffolds,
        progress: (text) => ctx.progress(text),
        setScaffolds: (list) => {
          s.scaffolds = list.map((c) => ({ ...c }));
          this.save();
        },
      });
      if (!out.ok) return fail(out.kind, out.detail);
      s.house.built = true;
      this.save();
      return ok(out.detail);
    }
    return fail("missing_input", "still short of building material");
  }

  /** Cells inside the house, in the blueprint's own frame (door in the middle of the z = depth-1 wall). */
  private inside(x: number, z: number): P3 {
    const h = this.state().house!;
    const c = orientCell({ x, y: 0, z }, h.facing, HOUSE.width, HOUSE.depth);
    return { x: h.origin.x + c.x, y: h.origin.y, z: h.origin.z + c.z };
  }

  private async furnish(ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const s = this.state();
    const want: Array<readonly [string, number, number]> = [["crafting_table", 1, 3], ["furnace", 5, 2], ["chest", 4, 1], ["chest", 5, 1], ["torch", 5, 3], ["torch", 1, 2]];
    const left = want.filter(([, x, z]) => nameAt(bot, this.inside(x, z)) === "air" || nameAt(bot, this.inside(x, z)) === null);
    if (left.length > 0) {
      const need: Record<string, number> = {};
      for (const [item] of left) need[item] = (need[item] ?? 0) + 1;
      const got = await this.items.roam(Object.entries(need).map(([item, count]) => ({ item, count })), ctx, this.roam());
      if (!got.ok) return got;
      const r = await travelTo(bot, this.inside(3, 2), 1, "my house", ctx);
      if (!r.ok) return r;
      for (const [item, x, z] of left) {
        const p = await placeAt(bot, item, [this.inside(x, z)], ctx);
        if (!p) return fail(ctx.signal.aborted ? "cancelled" : "internal", `couldn't put the ${item} in the house`);
        if (item === "chest") s.chests.unshift(p); // the harvest goes in the house from now on
        if (item === "furnace") this.items.adopt(p);
        this.save();
      }
    }
    s.house!.furnished = true;
    this.save();
    return ok("the house is furnished");
  }

  private async bed(ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const held = (): string | undefined => bot.inventory.items().find((i) => i.name.endsWith("_bed"))?.name;
    const foot = this.inside(2, 1);
    if (!/_bed$/.test(nameAt(bot, foot) ?? "")) {
      if (!held()) {
        const got = await this.items.roam([{ item: "white_bed", count: 1 }], ctx, this.roam());
        if (!got.ok) return got;
      }
      const stand = this.inside(3, 1);
      const r = await travelTo(bot, stand, 1, "my house", ctx);
      if (!r.ok) return r;
      // a bed runs away from whoever puts it down: from here its head ends up in the corner
      await navigate(bot, new goals.GoalBlock(stand.x, stand.y, stand.z), { label: "beside the bed", target: vec(stand), timeoutMs: 15_000, escape: "none" });
      if (!(await placeAt(bot, held() ?? "", [foot], ctx))) return fail("internal", "couldn't put the bed down");
    }
    this.state().house!.bed = true;
    this.save();
    return ok("there is a bed in the house");
  }

  // ── crops from elsewhere ──────────────────────────────────────────────

  private missing(): Crop[] {
    const inv = this.inv();
    const all = this.state().plots.flatMap((p) => plotReport(p, this.view, inv)?.missing ?? []);
    return [...new Set(all)].filter((c) => (inv[CROP_INFO[c].seed] ?? 0) === 0);
  }

  private async forage(ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    const s = this.state();
    const stopped = stoppedFn(bot, ctx);
    const want = new Set(this.missing()); // now: the field may be out of sight later
    const base = plotCentre(s.plots[0]!);
    getBotState(bot.username)?.cancellation.begin();
    const got: string[] = [];
    const a = s.forays++ * GOLDEN;
    this.save();
    for (let d = 0; d <= FORAY_DIST && !stopped() && want.size > 0 && ctx.deadline - Date.now() > 3 * MIN; d += FORAY_HOP) {
      if (d > 0) await walkLegs(bot, { x: base.x + Math.cos(a) * d, y: base.y, z: base.z + Math.sin(a) * d }, 8, "wherever crops grow", ctx);
      for (const crop of [...want]) {
        if (stopped()) break;
        if (await this.collect(crop, ctx)) {
          want.delete(crop);
          got.push(CROP_INFO[crop].seed);
        }
      }
    }
    if (stopped()) return fail("cancelled", "stopped");
    await travelTo(bot, base, 10, "my farm", ctx);
    return got.length > 0 ? ok(`found ${got.join(", ")}`) : fail("no_source", "found no new crops on this trip");
  }

  /** Wild fruit is anybody's; ripe plants only from a village, a few, replanted. Nobody's farm is touched. */
  private async collect(crop: Crop, ctx: ChoreRunContext): Promise<boolean> {
    const { bot } = this;
    const stopped = stoppedFn(bot, ctx);
    const { seed, ripeAge } = CROP_INFO[crop];
    const id = bot.registry.blocksByName[crop]?.id;
    if (id === undefined) return false;
    const world = await readWorldKnowledge(this.username).catch(() => null);
    const kept = [...(world?.pois ?? []).filter((p) => HOME_POI.test(p.type)).map((p) => p.position), ...(world?.containers ?? []).filter((c) => !c.seen).map((c) => c.position)];
    const spots = bot
      .findBlocks({ matching: id, maxDistance: CROP_SCAN, count: 128 })
      .filter((p) => !kept.some((k) => flatDist(k, p) <= BASE_KEEP) && !this.avoidFields(1)(p.x, p.z) && (ripeAge === null || Number(bot.blockAt(p)?.getProperties()["age"] ?? 0) >= ripeAge));
    let took = 0;
    for (const p of spots) {
      if (stopped() || took >= (ripeAge === null ? 1 : VILLAGE_TAKE)) break;
      if (!this.mayTake(p, ripeAge !== null)) continue;
      const r = await travelTo(bot, p, 3, `some ${crop}`, ctx);
      if (!r.ok) continue;
      if (!this.mayTake(p, ripeAge !== null)) continue; // closer now: villagers and players come into view
      await tracked(bot, "tend", { take: crop }, async () => {
        this.cutAt = Date.now();
        if (await this.dig(p)) {
          took++;
          this.cutAt = Date.now();
          await sleepAbortable(600, ctx.signal);
          await pickUpNearby(bot, { maxDist: 5 });
          if (ripeAge !== null && itemCount(bot, seed) > 0) await this.perform({ op: "plant", at: p.offset(0, -1, 0), crop }, () => bot.health <= 0); // somebody else's field: replanted even when it is being called away
        }
        return { ok: true, message: `took ${took} ${crop}` };
      });
    }
    if (took === 0 || stopped()) return false;
    if (itemCount(bot, seed) === 0) await this.items.roam([{ item: seed, count: 4 }], ctx, {}); // seeds from the fruit, by hand
    return itemCount(bot, seed) > 0;
  }

  private mayTake(p: Vec3, planted: boolean): boolean {
    const { bot } = this;
    const built = bot.findBlocks({ point: p, matching: ((b: { name: string }) => isCraftedBlockName(b.name) || b.name === "farmland") as never, maxDistance: 12, count: 6 }).length >= 6;
    if (!planted && !built) return true;
    const bell = bot.registry.blocksByName["bell"]?.id;
    if (bell === undefined || !bot.findBlock({ point: p, matching: bell, maxDistance: CROP_SCAN })) return false;
    return Object.values(bot.entities).filter((e) => e?.name === "villager" && e.position.distanceTo(p) <= VILLAGER_NEAR).length >= 2;
  }

  private async stroll(home: P3 | null, ctx: ChoreRunContext): Promise<StepResult> {
    const { bot } = this;
    if (!home) return ok("nowhere to go");
    const spot = pickWanderSpot((p) => bot.blockAt(p), bot.entity.position, home, Math.random, false);
    if (!spot) return fail("no_source", "no spot to stand");
    getBotState(bot.username)?.cancellation.begin();
    const r = await navigate(bot, new goals.GoalNear(spot.x, spot.y, spot.z, 1), { label: "a spot by the field", target: spot, timeoutMs: 25_000, escape: "none" });
    if (r.ok) await bot.lookAt(new Vec3(home.x, home.y, home.z), false).catch(() => {});
    await sleepAbortable(2_000, ctx.signal);
    return r.ok ? ok("looked over the farm") : fail("unreachable", r.message);
  }
}

const key = (t: CellTask): string => `${t.op}:${t.at.x},${t.at.y},${t.at.z}`;
