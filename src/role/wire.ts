/** Wires a RoleController to a live bot. Imported only from src/index.ts (it depends on the agent module). */
import type { Bot } from "mineflayer";
import { getAgent } from "../agent/npc-agent.js";
import { recordEvent } from "../observability/telemetry.js";
import type { JobRunner } from "../jobs/runner.js";
import { inventoryTotals } from "../jobs/world-view.js";
import { getCurrentConversationPartner, lastExchangeAt } from "../orchestrator/chat-router.js";
import { isCreative } from "../skills/game-mode.js";
import { isFood } from "../skills/survival.js";
import type { BotState } from "../state/index.js";
import { loadJson, memoryFileFor, saveJsonAtomic } from "../state/persist.js";
import { RoleController, type RoleState } from "./controller.js";
import { NightWatch, isAsleep } from "./bedtime.js";
import { isSeed } from "./farmer/needs.js";
import { FarmerPolicy } from "./farmer/policy.js";
import { HARD_RADIUS, dist3 } from "./group.js";
import { POINT_BLANK } from "./guard.js";
import { Guard } from "./guard-fight.js";
import { ItemWorker } from "./item-work.js";
import { LookAround } from "./look-around.js";
import { MinerPolicy } from "./miner/policy.js";
import { triggerValue } from "../perks/numbers.js";
import { PerkSync } from "./perk-sync.js";
import { Progress, type Levels } from "./progress.js";
import { registerRole, unregisterRole } from "./registry.js";
import { ROLE_NAMES, type P3, type RoleObs, type SeenPlayer } from "./types.js";
import { createChoreWork } from "./work.js";

const TICK_MS = 500;
const SPECTATOR = 3;

const FOOD_PICKUP_RADIUS = 16;

/** The nearest dropped item of a kind. */
function itemNear(bot: Bot, wanted: (name: string) => boolean): P3 | null {
  const me = bot.entity.position;
  let best: { pos: P3; dist: number } | null = null;
  for (const e of Object.values(bot.entities)) {
    if (e?.name !== "item") continue;
    const dist = e.position.distanceTo(me);
    if (dist > (best?.dist ?? FOOD_PICKUP_RADIUS) || !wanted(e.getDroppedItem()?.name ?? "")) continue;
    best = { pos: { x: e.position.x, y: e.position.y, z: e.position.z }, dist };
  }
  return best?.pos ?? null;
}

export function observeRole(bot: Bot, bots: ReadonlySet<string>, night: NightWatch): RoleObs | null {
  if (!bot.entity || bot.health <= 0) return null;
  const visible: SeenPlayer[] = [];
  const online: string[] = [];
  for (const p of Object.values(bot.players)) {
    if (!p?.username || p.username === bot.username || bots.has(p.username) || p.gamemode === SPECTATOR) continue;
    online.push(p.username);
    const e = p.entity;
    if (e?.position) visible.push({ name: p.username, pos: { x: e.position.x, y: e.position.y, z: e.position.z } });
  }
  const s = bot.entity.position;
  return {
    self: { x: s.x, y: s.y, z: s.z },
    health: bot.health,
    food: bot.food,
    visible,
    online,
    partner: getCurrentConversationPartner(bot.username),
    inventory: inventoryTotals(bot.inventory.slots),
    freeSlots: bot.inventory.emptySlotCount(),
    foodHeld: bot.inventory.items().reduce((n, it) => n + (isFood(it.name) ? it.count : 0), 0),
    foodOnGround: itemNear(bot, isFood),
    seedsOnGround: itemNear(bot, isSeed),
    inBed: visible.filter((p) => { const e = bot.players[p.name]?.entity; return !!e && isAsleep(bot, e); }).map((p) => p.name),
    shelter: night.shelter(visible.filter((p) => dist3(p.pos, s) <= HARD_RADIUS)),
    sleeping: bot.isSleeping === true,
    creative: isCreative(bot),
  };
}

export function attachRole(bot: Bot, username: string, allBots: readonly string[], state: BotState, runner: JobRunner): RoleController {
  const path = memoryFileFor(username, "role.json");
  const bots = new Set(allBots);
  const guard = new Guard(bot, process.env.GUARD_RESCUE === "1");
  const night = new NightWatch(bot);
  const look = new LookAround(bot, username);
  bot.on("entityHurt", (entity, source) => {
    if (source && entity === bot.entity) guard.noteSelfHurt(source);
    if (source && entity?.type === "player" && entity !== bot.entity && entity.username && !bots.has(entity.username)) guard.noteHurt(entity.username, source);
  });
  const items = new ItemWorker(bot, username);
  const levelsPath = memoryFileFor(username, "role-levels.json");
  const progress = new Progress(() => loadJson<{ xp: Levels }>(levelsPath), (s) => saveJsonAtomic(levelsPath, s));
  const ctl: RoleController = new RoleController({
    username,
    runner,
    policies: [new FarmerPolicy(bot, username, items), new MinerPolicy(bot, username, items)],
    progress,
    perksChanged: () => void perks.push(),
    perksActive: () => perks.installed === true,
    observe: () => observeRole(bot, bots, night),
    // a tool running outside a job belongs to a Haiku task (a chore's own steps run inside one)
    agentBusy: () => getAgent(username)?.isBusy() === true,
    toolRunning: () => state.currentTool.current() !== null && !runner.isRunning(),
    threat: (members) => {
      const act = guard.decide(members);
      if (!act) return null;
      const near = dist3(bot.entity.position, act.mob.pos) <= POINT_BLANK;
      return { label: act.kind === "fight" ? `fighting a ${act.mob.name} (${act.why})` : `getting away from a ${act.mob.name} (${act.why})`, urgent: near || act.why.startsWith("it hurt") };
    },
    lastTalkAt: () => lastExchangeAt(username),
    notice: (members, now) => look.look(members, now),
    work: createChoreWork(bot, guard, items),
    notify: (text) => getAgent(username)?.pushRoleEvent(text),
    record: (e) => {
      recordEvent(username, e);
      if (e.kind === "role_chore") console.log(`[${username}] role chore ${e.phase}: ${e.label}${e.outcome ? ` — ${e.outcome} (${Math.round(e.durationMs / 1000)}s)` : ""}`);
      else if (e.kind === "role_xp") console.log(`[${username}] role xp: ${e.role} +${e.xp} (${e.why}), ${e.total} in all, level ${e.level}`);
      else if (e.kind === "role_event") console.log(`[${username}] role event ${e.event}: ${e.detail}`);
    },
    load: () => {
      const s = loadJson<RoleState>(path);
      return s && s.role !== null && !ROLE_NAMES.includes(s.role) ? null : s;
    },
    save: (s) => saveJsonAtomic(path, s),
  });
  const perks = new PerkSync(bot, username, () => triggerValue(ctl.role(), ctl.level()));
  registerRole(username, ctl);
  const timer = setInterval(() => void ctl.tick(), TICK_MS);
  bot.once("end", () => {
    clearInterval(timer);
    ctl.dispose();
  });
  return ctl;
}

export { unregisterRole };
