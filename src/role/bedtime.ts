/** Bot-bound half of the nights: who is asleep, who is indoors, sleeping along and staying in. */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import type { ChoreRunContext } from "../jobs/runner.js";
import type { StepResult } from "../jobs/types.js";
import { navigate } from "../skills/navigation.js";
import { placeFromInventoryNearby } from "../skills/place-helper.js";
import { sleepIn } from "../skills/survival.js";
import { getBotState } from "../state/index.js";
import { dist3 } from "./group.js";
import { isIndoors, roomSpot } from "./indoors.js";
import { deepUnder } from "./item-work.js";
import { fail, ok, sleepAbortable } from "./result.js";
import type { P3, SeenPlayer } from "./types.js";

const { goals } = pathfinderPkg;
/** Mobs spawn in the open between these day ticks. */
const DARK_FROM = 12_500;
const DARK_TO = 23_500;
const POSE_SLEEPING = 2;
const BED_RADIUS = 24;
/** Indoors and this close = inside with them, also when upstairs. */
const WITH_THEM = 12;
const RECHECK_MS = 2_000;
/** Everyone out of bed for this long: get up too. */
const UP_AFTER_MS = 3_000;

export function isAsleep(bot: Bot, e: Entity): boolean {
  const keys = (bot.registry.entitiesByName["player"] as { metadataKeys?: string[] } | undefined)?.metadataKeys ?? [];
  const i = keys.indexOf("pose");
  return (e.metadata as unknown as unknown[] | undefined)?.[i >= 0 ? i : 6] === POSE_SLEEPING;
}

const isDark = (bot: Bot): boolean => {
  const t = bot.time?.timeOfDay;
  return typeof t === "number" && t >= DARK_FROM && t < DARK_TO;
};
/** In a building (a mine is not one: nobody waits out the night in there). */
const inBuilding = (bot: Bot, p: P3): boolean => isIndoors((v) => bot.blockAt(v, false), p) && !deepUnder(bot, p);

/** Whether the players are spending the night inside, and whether the bot is in there with them. Cached: it reads a lot of blocks. */
export class NightWatch {
  private at = 0;
  private value: "in" | "go_in" | null = null;

  constructor(private readonly bot: Bot) {}

  shelter(players: readonly SeenPlayer[]): "in" | "go_in" | null {
    if (!isDark(this.bot)) return null;
    if (Date.now() - this.at < RECHECK_MS) return this.value;
    this.at = Date.now();
    const inside = players.filter((p) => inBuilding(this.bot, p.pos));
    // someone still outside is who needs the company
    if (inside.length === 0 || inside.length < players.length) return (this.value = null);
    const me = this.bot.entity.position;
    return (this.value = inside.some((p) => dist3(p.pos, me) <= WITH_THEM) && inBuilding(this.bot, me) ? "in" : "go_in");
  }
}

export async function goInside(bot: Bot, members: readonly SeenPlayer[], ctx: ChoreRunContext): Promise<StepResult> {
  getBotState(bot.username)?.cancellation.begin();
  const me = bot.entity.position;
  const near = [...members].sort((a, b) => dist3(a.pos, me) - dist3(b.pos, me));
  for (const m of near) {
    const spot = roomSpot((v) => bot.blockAt(v, false), m.pos, members.map((o) => o.pos));
    if (!spot) continue;
    // exactly that cell: one block off can be the wrong side of the wall
    const r = await navigate(bot, new goals.GoalBlock(spot.x, spot.y, spot.z), { label: `inside with ${m.name}`, target: spot, timeoutMs: 40_000, escape: "none" });
    if (ctx.signal.aborted) return fail("cancelled", "stopped");
    return r.ok ? ok(`inside with ${m.name}`) : fail("unreachable", r.message);
  }
  return fail("no_source", "no room to stand in there");
}

/** Nearest bed nobody is in. */
function freeBed(bot: Bot): Vec3 | null {
  const ids = bot.registry.blocksArray.filter((b) => b.name.endsWith("_bed")).map((b) => b.id);
  const beds = bot.findBlocks({ matching: ids, maxDistance: BED_RADIUS, count: 32 });
  return beds.find((p) => String(bot.blockAt(p)?.getProperties()["occupied"]) !== "true") ?? null;
}

/** Sleep while the others sleep, so the night can pass (it doesn't as long as someone is up). */
export async function sleepAlong(bot: Bot, names: readonly string[], ctx: ChoreRunContext): Promise<StepResult> {
  getBotState(bot.username)?.cancellation.begin();
  let bed = freeBed(bot);
  let placed = false;
  if (!bed) {
    const held = bot.inventory.items().find((i) => i.name.endsWith("_bed"));
    if (!held) return fail("missing_input", "no free bed around and none on me");
    const r = await placeFromInventoryNearby(bot, held.name);
    if (!r.ok) return fail("internal", r.message);
    bed = freeBed(bot);
    placed = true;
    if (!bed) return fail("internal", "placed my bed but can't find it");
  }
  try {
    const r = await sleepIn(bot, { pos: bed });
    if (!r.ok) return fail(ctx.signal.aborted ? "cancelled" : "unreachable", r.message);
    let upSince: number | null = null;
    while (bot.isSleeping && !ctx.signal.aborted && Date.now() < ctx.deadline) {
      const asleep = names.some((n) => { const e = bot.players[n]?.entity; return !!e && isAsleep(bot, e); });
      upSince = asleep ? null : (upSince ?? Date.now());
      if (upSince !== null && Date.now() - upSince > UP_AFTER_MS) break;
      await sleepAbortable(500, ctx.signal);
    }
    return ctx.signal.aborted ? fail("cancelled", "stopped") : ok("slept while the others slept");
  } finally {
    if (bot.isSleeping) await bot.wake().catch(() => {});
    if (placed && !ctx.signal.aborted) {
      const b = bot.blockAt(bed);
      if (b?.name.endsWith("_bed")) await bot.dig(b).catch(() => {}); // its own bed comes along again
      await sleepAbortable(1_000, ctx.signal);
    }
  }
}
