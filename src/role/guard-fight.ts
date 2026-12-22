/** Bot-bound half of the guard: reads the mobs around the bot and does the fighting. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { ChoreRunContext } from "../jobs/runner.js";
import type { StepResult } from "../jobs/types.js";
import { isDarkHours } from "../skills/auto-behaviors.js";
import { MELEE_DIST, Swinger } from "../skills/combat.js";
import { customName, entityMeta } from "../skills/kept.js";
import { ensureMovements, type BotWithPathfinder } from "../skills/pathfinder-config.js";
import { getBotState } from "../state/index.js";
import { recordEvent } from "../observability/telemetry.js";
import { dist3, nearestMember } from "./group.js";
import { ENGAGE_RADIUS, HurtLog, IgnoreList, ME, RESCUE_RADIUS, RETREAT_HEALTH, SELF_DEFENCE_DIST, SELF_HURT_RADIUS, chaseDist, chaseOver, decideGuard, shoots, type GuardAction, type GuardView, type MobInfo } from "./guard.js";
import { pickRetreat } from "./retreat.js";
import { RAISE_WORTH_MS, Shield } from "./shield.js";
import type { P3, SeenPlayer } from "./types.js";

const { goals } = pathfinderPkg;

const REACH = 3;
const TICK_MS = 50;
const GUARD_MAX_MS = 45_000;
/** Mobs keep appearing for a moment after a kill; look again this long before going back to the chore. */
const LINGER_MS = 800;
const IGNORE_MS = 20_000;
/**
 * Creepers go for one player and keep to them, whoever hits them. One starts to hiss within 3 blocks of its target, blows
 * up 1.5 s later, and calms down (as slowly) only when the target is over 7 blocks away. So: hit it, driving it back,
 * until it hisses. If a player is that close it is after them, and more blows are all that helps; otherwise it is after
 * the bot, which gets clear until the fuse has run back.
 */
const CREEPER_BACKOFF_MS = 4_000;
const CREEPER_SAFE = 7.5;
const CREEPER_TARGET_DIST = 4;
/** Still this close with the fuse this far gone: running won't do any more, a shield will. */
const BRACE_DIST = 5.5;
const BRACE_FUSE_MS = 900;
/** Fuse left over that is short enough to walk up to it again. */
const FUSE_CALM_MS = 200;
/** A blow with a stone sword or better kills at or below this. */
const LAST_BLOW_HEALTH = 5;
const FLEE_DIST = 18;
const UNDER_FIRE_MS = 4_000;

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
  private selfHurtAt = -Infinity;
  private readonly shield: Shield;

  /** `rescue`: go further than the engage radius for a player who is about to die. */
  constructor(private readonly bot: Bot, private readonly rescue = false) {
    this.shield = new Shield(bot);
  }

  noteHurt(victim: string, attacker: Entity): void {
    if (attacker.type === "player") return; // PvP is the players' own business
    this.hurts.note({ attackerId: attacker.id, victim, at: Date.now() });
  }

  noteSelfHurt(attacker: Entity): void {
    this.selfHurtAt = Date.now();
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
      if (!(e.kind ?? "").toLowerCase().includes("hostile") || me.distanceTo(e.position) > (this.rescue ? RESCUE_RADIUS : SELF_HURT_RADIUS)) continue;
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
    const live = members.map((m) => {
      const e = bot.players[m.name]?.entity;
      const health = e ? Number(entityMeta(bot, e, "health", 9)) : NaN;
      return { name: m.name, pos: e?.position ?? m.pos, ...(health > 0 ? { health } : {}) };
    });
    const view: GuardView = {
      now,
      self: { x: p.x, y: p.y, z: p.z },
      health: bot.health,
      members: live,
      rescue: this.rescue,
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
    await this.shield.arm();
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
      this.shield.lower();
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
    // a creeper that is after the bot is best hit from as far as the sword reaches
    const atPlayer = (e: Entity): boolean => members().some((m) => dist3(m.pos, e.position) <= CREEPER_TARGET_DIST);
    const follow = (): void => {
      if (!following) bot.pathfinder.setGoal(new goals.GoalFollow(target, creeper && !atPlayer(target) ? 2 : MELEE_DIST), true);
      following = true;
    };
    /** How far the creeper's fuse has burnt, as well as can be told from here. */
    let fuse = 0;
    let fuseAt = Date.now();
    const hissing = (e: Entity): boolean => {
      const on = entityMeta(bot, e, "swell_dir", 16) === 1;
      const t = Date.now();
      fuse = Math.max(0, fuse + (on ? t - fuseAt : fuseAt - t));
      fuseAt = t;
      return on;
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
        if (creeper && hissing(live) && !atPlayer(live)) {
          const last = Number(entityMeta(bot, live, "health", 9) ?? 20) <= LAST_BLOW_HEALTH && swing.ready() && lastDist <= REACH;
          if (!last) {
            this.shield.lower();
            await this.backOff(live, () => stopped() || (!hissing(live) && fuse <= FUSE_CALM_MS), () => fuse >= BRACE_FUSE_MS);
            following = false;
            continue;
          }
        }
        if (swing.ready()) this.shield.lower();
        if (await swing.tryHit(live, creeper)) {
          swings += 1;
          progressAt = Date.now();
        }
        // behind the shield until the next blow
        if (this.shield.held && !this.shield.raised && lastDist <= REACH && swing.readyIn() >= RAISE_WORTH_MS) {
          await bot.lookAt(eye(live.position, (live.height ?? 1.6) * 0.8), true).catch(() => {});
          this.shield.raise();
        }
        follow();
        await sleep(TICK_MS);
      }
      return false;
    } finally {
      this.shield.lower();
      bot.pathfinder.setGoal(null);
    }
  }

  /** Out of the blast, and stay out until `done`; behind the shield when it is about to go off (`lateNow`) all the same. */
  private async backOff(from: Entity, done: () => boolean, lateNow: () => boolean): Promise<void> {
    const bot = this.bot as BotWithPathfinder;
    bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(from, Math.ceil(CREEPER_SAFE) + 1)), true);
    bot.setControlState("sprint", true);
    const t0 = Date.now();
    while (!done() && Date.now() - t0 < CREEPER_BACKOFF_MS && bot.entities[from.id]) {
      if (this.shield.held && lateNow() && bot.entity.position.distanceTo(from.position) <= BRACE_DIST) {
        if (!this.shield.raised) bot.pathfinder.setGoal(null);
        bot.setControlState("sprint", false);
        await bot.lookAt(eye(from.position, 1), true).catch(() => {});
        this.shield.raise();
      }
      await sleep(TICK_MS);
    }
    this.shield.lower();
  }

  /** Get away from `mob`: toward the nearest player unless that means running past it, else straight away. */
  private async fallBack(mob: MobInfo, members: () => readonly SeenPlayer[], stopped: () => boolean): Promise<void> {
    const bot = this.bot as BotWithPathfinder;
    const live = bot.entities[mob.id];
    if (!live) return;
    const me = bot.entity.position;
    const strong = mob.name === "creeper" || mob.name === "warden";
    const beside = members().some((m) => dist3(m.pos, me) <= 4);
    // already with someone who keeps it off the bot: stay by them. Still being hit, or shot at: that isn't working, run.
    const ranged = shoots(mob.name) || mob.trident === true;
    const underFire = ranged || Date.now() - this.selfHurtAt < UNDER_FIRE_MS;
    if (!strong && beside && !underFire) {
      await sleep(500);
      return;
    }
    const friend = beside || ranged ? undefined : members()
      .map((m) => m.pos)
      .filter((p) => dist3(p, live.position) > dist3(p, me) && !strong)
      .sort((a, b) => dist3(a, me) - dist3(b, me))[0];
    const at = (p: Vec3) => bot.blockAt(p, false);
    const others = this.mobs([]).filter((m) => m.id !== mob.id && dist3(m.pos, me) <= ENGAGE_RADIUS).map((m) => m.pos);
    const spot = friend ? null : pickRetreat(at, me, live.position, others, members().map((m) => m.pos), (a, b) => clearLine(at, eye(a, 1.5), eye(b, 1.5)));
    if (friend) bot.pathfinder.setGoal(new goals.GoalNear(friend.x, friend.y, friend.z, 2));
    else if (spot) bot.pathfinder.setGoal(new goals.GoalNear(spot.x, spot.y, spot.z, 1));
    else bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(live, FLEE_DIST)), true);
    console.log(`[${bot.username}] guard: getting clear of the ${mob.name}${mob.trident ? " with a trident" : ""}, ${Math.round(dist3(me, live.position))} blocks off, health ${Math.round(bot.health)}${spot ? ` -> ${spot.x} ${spot.y} ${spot.z}` : ""}`);
    const t0 = Date.now();
    // one that shoots follows and carries on: get properly out of its range
    const enough = ranged ? FLEE_DIST - 1 : ENGAGE_RADIUS + 1;
    while (!stopped() && Date.now() - t0 < (ranged ? 9_000 : 6_000)) {
      const e = bot.entities[mob.id];
      if (!e || bot.entity.position.distanceTo(e.position) > enough) break;
      if (friend && dist3(friend, bot.entity.position) <= 3) break;
      if (spot && dist3(spot, bot.entity.position) <= 2) break;
      await sleep(TICK_MS * 2);
    }
    bot.pathfinder.setGoal(null);
  }
}
