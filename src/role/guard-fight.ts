/** Bot-bound half of the guard: reads the mobs around the bot and does the fighting. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { ChoreRunContext } from "../jobs/runner.js";
import type { StepResult } from "../jobs/types.js";
import { isDarkHours } from "../skills/auto-behaviors.js";
import { MELEE_DIST, Swinger } from "../skills/combat.js";
import { customName } from "../skills/kept.js";
import { ensureMovements, type BotWithPathfinder } from "../skills/pathfinder-config.js";
import { getBotState } from "../state/index.js";
import { recordEvent } from "../observability/telemetry.js";
import { dist3, nearestMember } from "./group.js";
import { ENGAGE_RADIUS, HurtLog, IgnoreList, ME, RETREAT_HEALTH, SELF_DEFENCE_DIST, SELF_HURT_RADIUS, chaseDist, chaseOver, decideGuard, shoots, type GuardAction, type GuardView, type MobInfo } from "./guard.js";
import type { P3, SeenPlayer } from "./types.js";

const { goals } = pathfinderPkg;

const REACH = 3;
const TICK_MS = 50;
const GUARD_MAX_MS = 45_000;
/** Mobs keep appearing for a moment after a kill; look again this long before going back to the chore. */
const LINGER_MS = 800;
const IGNORE_MS = 20_000;
/** Creepers: one blow, then out of the blast radius before the fuse (1.5 s) can run down. */
const CREEPER_BACKOFF_MS = 1_100;
const CREEPER_SAFE = 6;
const FLEE_DIST = 18;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const eye = (p: P3, h: number): Vec3 => new Vec3(p.x, p.y + h, p.z);

/** Nothing solid on the straight line between two points (sampled, chunk not loaded counts as open). */
export function clearLine(blockAt: (p: Vec3) => { boundingBox?: string } | null, a: Vec3, b: Vec3): boolean {
  const d = b.minus(a);
  const n = Math.max(1, Math.ceil(d.norm() / 0.4));
  for (let i = 1; i < n; i++) {
    if (blockAt(a.plus(d.scaled(i / n)).floored())?.boundingBox === "block") return false;
  }
  return true;
}


export class Guard {
  private readonly hurts = new HurtLog();
  private readonly ignored = new IgnoreList();

  constructor(private readonly bot: Bot) {}

  noteHurt(victim: string, attacker: Entity): void {
    if (attacker.type === "player") return; // PvP is the players' own business
    this.hurts.note({ attackerId: attacker.id, victim, at: Date.now() });
  }

  noteSelfHurt(attacker: Entity): void {
    if (attacker.type !== "player" && attacker !== this.bot.entity) this.hurts.note({ attackerId: attacker.id, victim: ME, at: Date.now() });
  }

  /** Where the players are this moment: what the caller holds may be a few seconds old. */
  private livePos(members: readonly SeenPlayer[]): SeenPlayer[] {
    return members.map((m) => ({ ...m, pos: this.bot.players[m.name]?.entity?.position ?? m.pos }));
  }

  private mobs(members: readonly { pos: P3 }[]): MobInfo[] {
    const bot = this.bot;
    const me = bot.entity.position;
    const blockAt = (p: Vec3) => bot.blockAt(p, false);
    const out: MobInfo[] = [];
    for (const e of Object.values(bot.entities)) {
      if (!e?.position || e === bot.entity || e.type === "player" || e.isValid === false) continue;
      if (!(e.kind ?? "").toLowerCase().includes("hostile") || me.distanceTo(e.position) > SELF_HURT_RADIUS) continue;
      const at = eye(e.position, (e.height ?? 1.6) * 0.7);
      out.push({
        id: e.id,
        name: e.name ?? "mob",
        hostile: true,
        pos: { x: e.position.x, y: e.position.y, z: e.position.z },
        kept: customName(bot, e) !== null || Boolean((e as Entity & { vehicle?: unknown }).vehicle),
        trident: (e.heldItem ?? e.equipment?.[0])?.name === "trident",
        inWater: bot.blockAt(e.position, false)?.name === "water",
        seen: clearLine(blockAt, eye(me, 1.5), at) || members.some((m) => dist3(m.pos, e.position) <= ENGAGE_RADIUS && clearLine(blockAt, eye(m.pos, 1.5), at)),
      });
    }
    return out;
  }

  decide(members: readonly SeenPlayer[]): GuardAction | null {
    const bot = this.bot;
    if (!bot.entity || bot.health <= 0) return null;
    const now = Date.now();
    const p = bot.entity.position;
    const live = members.map((m) => ({ name: m.name, pos: bot.players[m.name]?.entity?.position ?? m.pos }));
    const view: GuardView = {
      now,
      self: { x: p.x, y: p.y, z: p.z },
      health: bot.health,
      members: live,
      mobs: this.mobs(live),
      hurts: this.hurts.recent(now),
      daytime: !isDarkHours((bot as { time?: { timeOfDay?: number } }).time?.timeOfDay),
      ignore: (id, hurtAt) => this.ignored.has(id, now, hurtAt),
    };
    return decideGuard(view);
  }

  /** Fight (or fall back) until nothing around needs it. Owns the bot's movement and hands meanwhile. */
  async run(members: () => readonly SeenPlayer[], ctx: ChoreRunContext): Promise<StepResult> {
    const bot = this.bot as BotWithPathfinder;
    const state = getBotState(bot.username);
    state?.cancellation.begin();
    const stopped = (): boolean => ctx.signal.aborted || state?.cancellation.isRequested() === true || !bot.entity || bot.health <= 0;
    ensureMovements(bot);
    const t0 = Date.now();
    let quietSince = 0;
    const kills: string[] = [];
    try {
      while (!stopped() && Date.now() - t0 < GUARD_MAX_MS) {
        const act = this.decide(members());
        if (!act) {
          quietSince ||= Date.now();
          if (Date.now() - quietSince > LINGER_MS) break;
          await sleep(TICK_MS * 2);
          continue;
        }
        quietSince = 0;
        ctx.progress(`${act.kind === "fight" ? "fighting" : "getting away from"} a ${act.mob.name}`);
        if (act.kind === "flee") await this.fallBack(act.mob, () => this.livePos(members()), stopped);
        else {
          const token = state?.currentTool.begin("attack", act.mob.name); // keeps the defend reflex from swinging too
          try {
            if (await this.fight(act.mob, act.protect, () => this.livePos(members()), stopped)) kills.push(act.mob.name);
            else await sleep(TICK_MS * 2); // whatever ended it, never a tight loop
          } finally {
            state?.currentTool.end(token);
          }
        }
      }
    } finally {
      bot.pathfinder.setGoal(null);
      bot.setControlState("sprint", false);
    }
    return { ok: true, detail: kills.length ? `killed ${kills.join(", ")}` : "nothing left to fight" };
  }


  /** One opponent. True when it died. */
  private async fight(mob: MobInfo, protect: string | null, members: () => readonly SeenPlayer[], stopped: () => boolean): Promise<boolean> {
    const bot = this.bot as BotWithPathfinder;
    const target = bot.entities[mob.id];
    if (!target) return false;
    const home = bot.entity.position.clone();
    const creeper = mob.name === "creeper";
    const swing = new Swinger(bot);
    await swing.arm();
    const armed = /_(sword|axe)$/.test(bot.heldItem?.name ?? "");
    if (creeper && !armed) {
      // twenty bare-handed blows on a creeper is a losing game
      this.ignored.add(mob.id, Date.now() + IGNORE_MS);
      await this.fallBack(mob, members, stopped);
      return false;
    }
    let swings = 0;
    let progressAt = Date.now();
    let following = false;
    let lastDist = bot.entity.position.distanceTo(target.position);
    const follow = (): void => {
      if (!following) bot.pathfinder.setGoal(new goals.GoalFollow(target, creeper ? 2 : MELEE_DIST), true);
      following = true;
    };
    const giveUp = (why: string): void => {
      console.log(`[${bot.username}] guard: leaving the ${mob.name} (${why})`);
      this.ignored.add(mob.id, Date.now() + IGNORE_MS);
    };
    follow();
    try {
      while (!stopped()) {
        const live = bot.entities[mob.id];
        if (!live || live.isValid === false) {
          const killed = swings > 0 && lastDist <= REACH + 3;
          if (killed) recordEvent(bot.username, { kind: "reflex", reflex: "defend", detail: `guard: killed ${mob.name} in ${swings} swing(s)` });
          return killed;
        }
        if (bot.health <= RETREAT_HEALTH) return false; // `decide` turns this into a retreat
        const guarded = protect ? members().find((m) => m.name === protect)?.pos : undefined;
        const anchor = guarded ?? nearestMember(bot.entity.position, members())?.player.pos ?? home;
        if (chaseOver(live.position, anchor, Date.now() - progressAt, guarded ? chaseDist(mob.name) : SELF_DEFENCE_DIST)) {
          giveUp(`chased far enough, ${swings} swing(s)`);
          if (shoots(mob.name)) await this.fallBack(mob, members, stopped); // it carries on shooting: don't stand there
          return false;
        }
        lastDist = bot.entity.position.distanceTo(live.position);
        if (await swing.tryHit(live)) {
          swings += 1;
          progressAt = Date.now();
          if (creeper) {
            await this.backOff(live, stopped);
            following = false;
          }
        }
        follow();
        await sleep(TICK_MS);
      }
      return false;
    } finally {
      bot.pathfinder.setGoal(null);
    }
  }

  private async backOff(from: Entity, stopped: () => boolean): Promise<void> {
    const bot = this.bot as BotWithPathfinder;
    bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(from, CREEPER_SAFE + 1)), true);
    const t0 = Date.now();
    while (!stopped() && Date.now() - t0 < CREEPER_BACKOFF_MS && bot.entities[from.id] && bot.entity.position.distanceTo(from.position) < CREEPER_SAFE) await sleep(TICK_MS);
  }

  /** Get away from `mob`: toward the nearest player unless that means running past it, else straight away. */
  private async fallBack(mob: MobInfo, members: () => readonly SeenPlayer[], stopped: () => boolean): Promise<void> {
    const bot = this.bot as BotWithPathfinder;
    const live = bot.entities[mob.id];
    if (!live) return;
    const me = bot.entity.position;
    const strong = mob.name === "creeper" || mob.name === "warden";
    if (!strong && members().some((m) => dist3(m.pos, me) <= 4)) {
      await sleep(500); // already with someone: stay by them (the defend reflex still hits back)
      return;
    }
    const friend = members()
      .map((m) => m.pos)
      .filter((p) => dist3(p, live.position) > dist3(p, me) && !strong)
      .sort((a, b) => dist3(a, me) - dist3(b, me))[0];
    bot.pathfinder.setGoal(
      friend ? new goals.GoalNear(friend.x, friend.y, friend.z, 2) : new goals.GoalInvert(new goals.GoalFollow(live, FLEE_DIST)),
      !friend,
    );
    const t0 = Date.now();
    while (!stopped() && Date.now() - t0 < 6_000) {
      const e = bot.entities[mob.id];
      if (!e || bot.entity.position.distanceTo(e.position) > ENGAGE_RADIUS + 1) break;
      if (friend && dist3(friend, bot.entity.position) <= 3) break;
      await sleep(TICK_MS * 2);
    }
    bot.pathfinder.setGoal(null);
  }
}
