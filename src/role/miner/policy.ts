/** The miner (v2/FARMER_MINER.md): tied to the home a player gave it, busy underground, back home when it can't go on. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { ChoreWork } from "../../jobs/runner.js";
import type { Job } from "../../jobs/types.js";
import { isFood } from "../../skills/survival.js";
import { loadJson, memoryFileFor, saveJsonAtomic } from "../../state/persist.js";
import type { ChoreBook, RoleView } from "../chores.js";
import { recovering } from "../chores.js";
import type { ItemWorker } from "../item-work.js";
import { deepUnder } from "../item-work.js";
import type { RoleNote, RolePolicy, TickInput } from "../policy.js";
import { isNight } from "../site/night.js";
import { flatDist } from "../site/travel.js";
import { surplus } from "../tidy.js";
import type { Chore, P3 } from "../types.js";
import { freshMiner, haulOf, selectMinerChore, tripOver, type MinerState, type MinerView } from "./needs.js";
import { HOME_RADIUS, MinerWork } from "./work.js";

const MIN = 60_000;
export const HOME_EVENT_GAP_MS = 10 * MIN;
/** After being made a miner without a home. */
const FIRST_ASK_MS = 3 * MIN;
const STUCK_EVENT_GAP_MS = 15 * MIN;
const FULL_EVENT_GAP_MS = 30 * MIN;
/** Hurt by something this recently counts as under attack. */
const ATTACK_MS = 8_000;
/** Failed trips before it says so (home) or gives the mine up (mine). */
const HOME_FAILS = 3;
const MINE_FAILS = 4;
/** Plain rock is all it throws away, and only when the bag fills up. */
const ROCK: Readonly<Record<string, number>> = { granite: 0, diorite: 0, andesite: 0, tuff: 0, calcite: 0, gravel: 0, dirt: 16, cobblestone: 128, cobbled_deepslate: 64, rotten_flesh: 0 };
const DAYTIME: ReadonlySet<Chore["kind"]> = new Set(["gather", "food", "cook", "mine"]);

export class MinerPolicy implements RolePolicy {
  readonly name = "miner";
  readonly guardsPlayers = false;
  readonly notices = false;
  private readonly file: string;
  private readonly state: MinerState;
  private readonly chores: MinerWork;
  private now!: MinerView;
  private hurtAt = -Infinity;
  private askedAt = -Infinity;
  private stuckAt = -Infinity;
  private fullAt = -Infinity;
  /** The home's height has been checked against the ground there. */
  private settled = false;
  /** A pickaxe is being crafted right now. */
  private makingPick = false;
  private homeFails = 0;
  private mineFails = 0;

  constructor(private readonly bot: Bot, private readonly username: string, items: ItemWorker) {
    this.file = memoryFileFor(username, "role-mine.json");
    this.state = { ...freshMiner(), ...loadJson<MinerState>(this.file) };
    this.chores = new MinerWork(bot, username, items, () => this.state, () => this.save());
    bot.on("entityHurt", (entity, source) => {
      if (source && entity === bot.entity) this.hurtAt = Date.now();
    });
  }

  private save(): void {
    saveJsonAtomic(this.file, this.state);
  }

  start(at: P3 | null): void {
    this.stuckAt = this.fullAt = -Infinity;
    // the model has just been told it has no home, and asks: don't make it ask twice
    this.askedAt = Date.now() - HOME_EVENT_GAP_MS + FIRST_ASK_MS;
    this.homeFails = this.mineFails = 0;
    if (at) {
      const home = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
      const { state: s } = this;
      if (!s.home || flatDist(s.home, home) > HOME_RADIUS) {
        // a mine a long way from the new home is no use
        if (s.mine && flatDist(s.mine.entrance, home) > 64) s.mine = null;
        s.chests = [];
        s.spent = [];
      }
      s.home = home;
      this.settled = false;
    }
    this.save();
  }

  /** Players get the height wrong, or leave it out: stand on the nearest ground at that spot. */
  private settleHome(self: P3): void {
    const { home } = this.state;
    if (this.settled || !home || flatDist(self, home) > 40) return;
    const at = (y: number) => this.bot.blockAt(new Vec3(home.x, y, home.z), false);
    if (!at(home.y)) return;
    this.settled = true;
    const open = (y: number): boolean => at(y)?.boundingBox === "empty" && at(y + 1)?.boundingBox === "empty" && at(y - 1)?.boundingBox === "block";
    for (let d = 0; d <= 48; d++) {
      const y = [home.y + d, home.y - d].find(open);
      if (y === undefined) continue;
      home.y = y;
      return this.save();
    }
  }

  view({ now, obs, lastTalkAt }: TickInput): RoleView {
    const { bot, state: s } = this;
    this.settleHome(obs.self);
    const { home } = s;
    const atHome = home !== null && flatDist(obs.self, home) <= HOME_RADIUS && Math.abs(obs.self.y - home.y) <= 4;
    const pickUses = bot.inventory.items().filter((i) => /^(stone|iron|diamond|netherite)_pickaxe$/.test(i.name)).reduce((n, i) => n + Math.max(0, i.maxDurability - (i.durabilityUsed ?? 0)), 0);
    const rock = Object.fromEntries(Object.entries(obs.inventory).filter(([i]) => i in ROCK));
    this.now = {
      now, obs, state: s, night: isNight(bot.time?.timeOfDay), below: deepUnder(bot, obs.self), pickUses,
      attacked: now - this.hurtAt < ATTACK_MS, isFood, atHome, surplus: surplus(rock, rock, obs.freeSlots, ROCK),
    };
    if (home && !atHome && this.now.below && !s.over) this.end(tripOver({ ...this.now, makingPick: this.makingPick }));
    // been home and the bag is empty: fit to go again, or it waits here until it is
    if (s.over && atHome && haulOf(obs.inventory, isFood).length === 0) {
      s.over = null;
      this.save();
    }
    return { now, obs, anchor: { kind: "site", at: home ?? obs.self }, lastTalkAt, askedForFood: false, awaitingFood: false, surplus: this.now.surplus };
  }

  private end(why: string | null): void {
    if (!why || !this.state.home) return;
    this.state.over = why;
    this.save();
    console.log(`[${this.username}] miner: trip over: ${why}`);
  }

  notes(): RoleNote[] {
    return [];
  }

  idleNotes({ now, obs }: RoleView): RoleNote[] {
    if (this.state.home || obs.online.length === 0 || now - this.askedAt < HOME_EVENT_GAP_MS) return [];
    this.askedAt = now;
    return [{ event: "need_home", text: "[role] need a home: nobody has told me where to bring my ores. Only ask the players in one line where my home is (they can stand there and say so, or give coordinates); I make my tools meanwhile and start mining once I know" }];
  }

  select(_view: RoleView, book: ChoreBook): Chore | null {
    return selectMinerChore(this.now, book);
  }

  preempt(_view: RoleView, book: ChoreBook, running: Chore): Chore | null {
    const v = this.now;
    if (running.kind === "mine" && this.state.home) {
      const why = this.state.over ?? tripOver(v);
      if (why) {
        if (!this.state.over) this.end(why);
        return { kind: "home", key: "home", label: `going home: ${why}` };
      }
    }
    if (v.night && !v.below && DAYTIME.has(running.kind) && book.ready("night", v.now)) return { kind: "night", key: "night", label: "turning in for the night" };
    return null;
  }

  idleText({ obs }: RoleView): string {
    if (!this.state.home) return "waiting to be told where my home is before I start mining";
    if (recovering(obs)) return "badly hurt, resting";
    return this.state.over ? `at home: ${this.state.over}` : "getting ready for the next trip";
  }

  place(): string | null {
    const { home, mine } = this.state;
    if (!home) return null;
    return `your home is at ${home.x}, ${home.y}, ${home.z}${mine ? `, your mine's entrance at ${mine.entrance.x}, ${mine.entrance.y}, ${mine.entrance.z}` : ""}`;
  }

  work(chore: Chore): ChoreWork | undefined {
    this.makingPick = chore.key === "pick-below" || chore.key === "iron-pick";
    return chore.kind === "guard" ? undefined : this.chores.work(chore);
  }

  ended(chore: Chore, job: Job, now: number): RoleNote | null {
    this.makingPick = false;
    const failed = job.status === "failed";
    const { state: s } = this;
    if (chore.kind === "home") {
      this.homeFails = failed ? this.homeFails + 1 : job.status === "done" ? 0 : this.homeFails;
      if (this.homeFails >= HOME_FAILS && now - this.stuckAt > STUCK_EVENT_GAP_MS) {
        this.stuckAt = now;
        const p = this.bot.entity.position;
        return { event: "stuck", text: `[role] can't get home: I'm at ${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)} (${job.failure?.detail ?? "no way through"}). Tell the players in one line; I keep trying` };
      }
    }
    if (chore.kind === "store" && failed && job.failure?.kind === "inventory_full" && now - this.fullAt > FULL_EVENT_GAP_MS) {
      this.fullAt = now;
      return { event: "storage_full", text: "[role] storage full: the chests at my home can't take any more. Tell the players in one line; I stop mining until there is room" };
    }
    if (chore.kind === "mine") {
      this.mineFails = job.status === "done" ? 0 : failed && job.failure?.kind === "unreachable" ? this.mineFails + 1 : this.mineFails;
      if (this.mineFails >= MINE_FAILS && s.mine) {
        this.mineFails = 0;
        s.spent.push(s.mine.entrance);
        s.mine = null;
        this.save();
      }
      if (!s.diamonds && this.bot.inventory.items().some((i) => i.name === "diamond")) {
        s.diamonds = true;
        this.save();
        return { event: "milestone", text: "[role] milestone: I just found my first diamonds" };
      }
    }
    return null;
  }
}
