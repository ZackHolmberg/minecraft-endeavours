/** The survivalist: stays with the players (v2/SURVIVALIST.md). */
import { FOOD_WAIT_MS, nightChore, pickupChore, recovering, selectChore, type ChoreBook, type RoleView } from "../chores.js";
import { GroupTracker, SOFT_RADIUS, type Anchor } from "../group.js";
import { FOOD_ASK } from "../needs.js";
import type { RoleNote, RolePolicy, TickInput } from "../policy.js";
import { surplus } from "../tidy.js";
import type { Chore } from "../types.js";

/** The group must be out of view this long before the model hears about it, and at most once per {@link LOST_EVENT_GAP_MS}. */
export const LOST_EVENT_AFTER_MS = 90_000;
export const LOST_EVENT_GAP_MS = 10 * 60_000;
/** Ask for food at most this often; food that lands near the bot in that time is taken as the answer. */
export const HUNGRY_EVENT_GAP_MS = 10 * 60_000;

/** Chores that can wait until morning. */
const ORDINARY: ReadonlySet<Chore["kind"]> = new Set(["wander", "gather", "food", "cook", "tidy"]);

export class SurvivalistPolicy implements RolePolicy {
  readonly name = "survivalist";
  readonly guardsPlayers = true;
  readonly notices = true;
  private readonly group = new GroupTracker();
  private lostEventAt = -Infinity;
  private hungryEventAt = -Infinity;

  start(): void {
    this.lostEventAt = -Infinity;
    this.hungryEventAt = -Infinity;
  }

  view({ now, obs, lastTalkAt, gained }: TickInput): RoleView {
    const anchor: Anchor = this.group.update(now, obs.visible, obs.online, obs.partner);
    const sinceAsked = now - this.hungryEventAt;
    return { now, obs, anchor, lastTalkAt, askedForFood: sinceAsked < HUNGRY_EVENT_GAP_MS, awaitingFood: sinceAsked < FOOD_WAIT_MS, surplus: surplus(obs.inventory, gained, obs.freeSlots) };
  }

  /** `busy`: away on an errand, or told to stay. */
  notes({ now, anchor: a }: RoleView, busy: boolean): RoleNote[] {
    if (a.kind !== "lost" || now - a.since < LOST_EVENT_AFTER_MS || now - this.lostEventAt < LOST_EVENT_GAP_MS || busy) return [];
    this.lostEventAt = now;
    return [{ event: "lost", text: `[role] lost the group: ${a.name} went out of view ${Math.round((now - a.since) / 1000)}s ago near ${fmt(a.lastSeen)} and I looked there` }];
  }

  /** Only once it has looked and found nothing (the food chore is backing off). */
  idleNotes({ now, obs, anchor }: RoleView, book: ChoreBook): RoleNote[] {
    if (obs.food > FOOD_ASK || obs.foodHeld > 0 || anchor.kind !== "group" || book.ready("food", now) || now - this.hungryEventAt < HUNGRY_EVENT_GAP_MS) return [];
    this.hungryEventAt = now;
    return [{ event: "hungry", wait: true, text: `[role] hungry: food ${Math.round(obs.food)}/20, nothing to eat on me and no animals I may hunt within ${SOFT_RADIUS} blocks. Only ask the players in chat; don't hunt or gather for this (I keep looking by myself, and I pick up food that is tossed to me)` }];
  }

  select(view: RoleView, book: ChoreBook): Chore | null {
    return selectChore(view, book);
  }

  preempt(view: RoleView, book: ChoreBook, running: Chore): Chore | null {
    return ORDINARY.has(running.kind) ? nightChore(view, book) ?? pickupChore(view, book) : null;
  }

  idleText({ anchor, obs }: RoleView): string {
    return anchor.kind === "none" ? "nobody around, waiting" : obs.shelter === "in" ? "inside with the group for the night" : recovering(obs) ? "badly hurt, resting near the group" : "idle near the group";
  }
}

const fmt = (p: { x: number; y: number; z: number }): string => `${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)}`;
