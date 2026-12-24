/** The farmer (v2/FARMER_MINER.md): tied to its field, not to the players. */
import type { Bot } from "mineflayer";
import type { ChoreWork } from "../../jobs/runner.js";
import type { Job } from "../../jobs/types.js";
import { loadJson, memoryFileFor, saveJsonAtomic } from "../../state/persist.js";
import type { ChoreBook, RoleView } from "../chores.js";
import { recovering } from "../chores.js";
import type { ItemWorker } from "../item-work.js";
import { FOOD_ASK } from "../needs.js";
import type { RoleNote, RolePolicy, TickInput } from "../policy.js";
import { isNight } from "../site/night.js";
import { flatDist } from "../site/travel.js";
import { surplus } from "../tidy.js";
import type { Chore, P3 } from "../types.js";
import { CROP_INFO, plotCentre, plotReport, type PlotReport } from "./layout.js";
import { askFor, freshFarmer, haulOf, KEEP, selectFarmerChore, type FarmerState, type FarmerView } from "./needs.js";
import { FarmerWork } from "./work.js";

const MIN = 60_000;
/** Ask for seeds at most this often. */
export const SEEDS_EVENT_GAP_MS = 30 * MIN;
const HUNGRY_EVENT_GAP_MS = 10 * MIN;
const FULL_EVENT_GAP_MS = 30 * MIN;
const LOOK_MS = 3_000;
const HOME_CHECK_MS = 15_000;
/** Chores that wait until morning. */
const DAYTIME: ReadonlySet<Chore["kind"]> = new Set(["gather", "food", "forage", "house", "furnish", "fence", "survey", "wander", "tidy"]);
/** Throw-away limits: seeds and produce go in a chest instead. */
const OWN_KEEP: Readonly<Record<string, number>> = { ...Object.fromEntries(Object.keys(KEEP).map((k) => [k, 640])), poisonous_potato: 0 };

/** Seeds lying near this soon after it cut a plant are its own. */
const OWN_DROPS_MS = 15_000;

export class FarmerPolicy implements RolePolicy {
  readonly name = "farmer";
  readonly guardsPlayers = false;
  readonly notices = false;
  private readonly file: string;
  private readonly state: FarmerState;
  private readonly chores: FarmerWork;
  private now!: FarmerView;
  private reports: Array<PlotReport | null> = [];
  private lookedAt = 0;
  private home: boolean | null = null;
  private homeAt = 0;
  private lastTendAt = 0;
  private seedsAt = -Infinity;
  private hungryAt = -Infinity;
  private fullAt = -Infinity;

  constructor(private readonly bot: Bot, username: string, items: ItemWorker) {
    this.file = memoryFileFor(username, "role-farm.json");
    this.state = { ...freshFarmer(), ...loadJson<FarmerState>(this.file) };
    this.chores = new FarmerWork(bot, username, items, () => this.state, () => this.save());
  }

  private save(): void {
    saveJsonAtomic(this.file, this.state);
  }

  start(at: P3 | null): void {
    this.seedsAt = this.hungryAt = this.fullAt = -Infinity;
    this.lookedAt = this.homeAt = 0;
    if (!at) {
      // told to farm again with no spot named: where it couldn't, it may now choose for itself
      if (this.state.blocked) this.state.named = this.state.blocked = null;
    } else {
      const there = this.state.plots.findIndex((p) => flatDist(plotCentre(p), at) <= p.size);
      if (there >= 0) this.state.plots.unshift(...this.state.plots.splice(there, 1)); // it farms there already
      this.state.named = there >= 0 ? null : { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
      this.state.blocked = null;
    }
    this.save();
  }

  view({ now, obs, lastTalkAt, gained }: TickInput): RoleView {
    const { state: s } = this;
    if (now - this.lookedAt > LOOK_MS || this.reports.length !== s.plots.length) {
      this.lookedAt = now;
      this.reports = s.plots.map((p) => plotReport(p, this.chores.view, obs.inventory));
    }
    const first = s.plots[0];
    if (first && now - this.homeAt > HOME_CHECK_MS) {
      this.homeAt = now;
      void this.chores.homeNear(first).then((h) => {
        if (h !== null) this.home = h;
      }).catch(() => {});
    }
    const junk = surplus(obs.inventory, gained, obs.freeSlots, OWN_KEEP);
    this.now = {
      now, obs, state: s, night: isNight(this.bot.time?.timeOfDay), reports: this.reports, home: first ? this.home : null,
      away: first ? flatDist(obs.self, plotCentre(first)) : 0, lastTendAt: this.lastTendAt, haul: haulOf(obs.inventory), surplus: junk,
    };
    return { now, obs, anchor: { kind: "site", at: first ? plotCentre(first) : obs.self }, lastTalkAt, askedForFood: false, awaitingFood: false, surplus: junk };
  }

  notes(): RoleNote[] {
    return [];
  }

  idleNotes({ now, obs }: RoleView, book: ChoreBook): RoleNote[] {
    const out: RoleNote[] = [];
    const seeds = askFor(this.now, book);
    if (seeds.length > 0 && now - this.seedsAt > SEEDS_EVENT_GAP_MS) {
      this.seedsAt = now;
      out.push({ event: "seeds", text: `[role] short of seeds: my field has no ${list(seeds)} yet and I found none around here. Only ask the players in chat whether they have some to spare; I pick up what is tossed to me` });
    }
    if (obs.food <= FOOD_ASK && obs.foodHeld === 0 && obs.online.length > 0 && !book.ready("food", now) && now - this.hungryAt > HUNGRY_EVENT_GAP_MS) {
      this.hungryAt = now;
      out.push({ event: "hungry", text: `[role] hungry: food ${Math.round(obs.food)}/20, nothing to eat on me and nothing found nearby. Only ask the players in chat; I keep looking by myself` });
    }
    return out;
  }

  select(_view: RoleView, book: ChoreBook): Chore | null {
    return selectFarmerChore(this.now, book);
  }

  preempt({ now, obs }: RoleView, book: ChoreBook, running: Chore): Chore | null {
    if (!DAYTIME.has(running.kind)) return null;
    if (this.now.night && book.ready("night", now)) return { kind: "night", key: "night", label: "turning in for the night" };
    // somebody tosses it seeds: worth stopping a long search for
    if (running.kind === "forage" && obs.seedsOnGround && now - this.chores.cutAt > OWN_DROPS_MS && obs.visible.length > 0 && book.ready("pickup", now)) return { kind: "pickup", key: "pickup", label: "picking up some seeds" };
    return null;
  }

  idleText({ obs }: RoleView): string {
    if (this.state.blocked) return `waiting: can't farm at the spot I was told (${this.state.blocked}); needs another spot`;
    return recovering(obs) ? "badly hurt, resting" : "keeping an eye on the farm";
  }

  place(): string | null {
    const p = this.state.plots[0];
    if (!p) return null;
    const c = plotCentre(p);
    const grows = [...new Set(this.reports.flatMap((r) => r?.growing ?? []))];
    return `your farm is at ${Math.round(c.x)}, ${c.y}, ${Math.round(c.z)}${grows.length > 0 ? `, growing ${list(grows.map((g) => CROP_INFO[g].blocks[0]!.replace("_stem", "s")))}` : ""}`;
  }

  work(chore: Chore): ChoreWork | undefined {
    return chore.kind === "guard" ? undefined : this.chores.work(chore);
  }

  ended(chore: Chore, job: Job, now: number): RoleNote | null {
    this.lookedAt = this.homeAt = 0; // look again at once
    if (chore.kind === "tend" && job.status === "done") this.lastTendAt = now;
    if (chore.kind === "survey" && chore.at && this.state.blocked) {
      return { event: "blocked", text: `[role] can't farm there: ${this.state.blocked} at ${chore.at.x}, ${chore.at.y}, ${chore.at.z}. Tell the player in one line and ask for another spot (setRole farmer with at); I wait until then` };
    }
    if (chore.kind === "store" && job.status === "failed" && job.failure?.kind === "inventory_full" && now - this.fullAt > FULL_EVENT_GAP_MS) {
      this.fullAt = now;
      return { event: "storage_full", text: "[role] storage full: my chests by the field can't take any more. Tell the players in one line that there is produce to collect" };
    }
    return null;
  }
}

const list = (a: readonly string[]): string => a.map((s) => s.replaceAll("_", " ")).join(", ");
