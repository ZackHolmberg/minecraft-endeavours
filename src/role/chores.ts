/** Chore selector (pure): what a survivalist does next, by priority over needs. */
import { SOFT_RADIUS, leashDistance, type Anchor } from "./group.js";
import { FOOD_URGENT, cookNeed, itemNeeds, needsFood } from "./needs.js";
import type { Drop } from "./tidy.js";
import type { Chore, ChoreKind, RoleObs } from "./types.js";

/** Shared pause between item chores, so the bot also has time to stand about. */
export const ITEMS_KEY = "items";
/** A source that isn't around won't appear in seconds: item chores back off from here. */
export const GATHER_BACKOFF_MS = 3 * 60_000;
export const GATHER_BACKOFF_MAX_MS = 15 * 60_000;
/** Animals do wander into view, and looking for them is cheap. */
export const FOOD_BACKOFF_MS = 60_000;

/** A chat this recent means someone is talking to the bot: stay put rather than wander off. */
export const TALK_QUIET_MS = 45_000;

/** Retry delay after a chore failed `streak` times in a row (1-based). */
export function choreBackoffMs(streak: number, base = 20_000, max = 5 * 60_000): number {
  return Math.min(max, base * 2 ** Math.max(0, streak - 1));
}

/** When each chore may run again. Keyed by `Chore.key`. */
export class ChoreBook {
  private readonly due = new Map<string, number>();
  private readonly fails = new Map<string, number>();

  ready(key: string, now: number): boolean {
    return now >= (this.due.get(key) ?? 0);
  }

  /** Not before `ms` from now, whatever the outcome (idle time between wanders). */
  rest(key: string, now: number, ms: number): void {
    this.due.set(key, now + ms);
  }

  ended(key: string, now: number, ok: boolean, base?: number, max?: number): void {
    if (ok) {
      this.fails.delete(key);
      return;
    }
    const streak = (this.fails.get(key) ?? 0) + 1;
    this.fails.set(key, streak);
    this.due.set(key, now + choreBackoffMs(streak, base, max));
  }

  clear(): void {
    this.due.clear();
    this.fails.clear();
  }
}

export interface RoleView {
  now: number;
  obs: RoleObs;
  anchor: Anchor;
  /** Epoch ms of the last chat to or from a player, 0 when there was none. */
  lastTalkAt: number;
  /** The bot asked for food a moment ago: whatever food turns up on the ground is probably for it. */
  askedForFood: boolean;
  /** Surplus to throw out, empty while there is room. */
  surplus: Drop[];
}

/** The night calls: the players went to bed, or are inside and the bot is not. Worth dropping an ordinary chore for. */
export function nightChore(v: RoleView, book: ChoreBook): Chore | null {
  if (v.anchor.kind !== "group") return null;
  if (v.obs.inBed.length > 0 && !v.obs.sleeping && book.ready("sleep", v.now)) return chore("sleep", "sleeping while the others sleep");
  if (v.obs.shelter === "go_in" && book.ready("inside", v.now)) return chore("inside", "staying inside with the group for the night");
  return null;
}

const chore = (kind: ChoreKind, label: string, key: string = kind): Chore => ({ kind, key, label });

export function selectChore(v: RoleView, book: ChoreBook): Chore | null {
  const pick = (c: Chore): Chore | null => (book.ready(c.key, v.now) ? c : null);

  if (v.anchor.kind === "none") return null; // nobody around: wait where it is
  if (leashDistance(v.obs.self, v.anchor) > SOFT_RADIUS) {
    return pick(chore("return", v.anchor.kind === "lost" ? `looking for ${v.anchor.name}` : "heading back to the group"));
  }
  const night = nightChore(v, book);
  if (night) return night;
  const o = v.obs;
  if (v.askedForFood && o.foodOnGround && book.ready("pickup", v.now)) return { kind: "pickup", key: "pickup", label: "picking up some food", at: o.foodOnGround };
  if (o.shelter === "in") return null; // everyone is in for the night: so is the bot
  if (v.now - v.lastTalkAt < TALK_QUIET_MS) return null; // somebody is talking to it
  if (v.surplus.length > 0 && book.ready("tidy", v.now)) return { kind: "tidy", key: "tidy", label: "throwing out some junk", drops: v.surplus };
  if (v.anchor.kind === "group" && book.ready(ITEMS_KEY, v.now)) {
    const food: Chore | null = needsFood(o.food, o.foodHeld) && o.freeSlots > 0 ? chore("food", "looking for something to eat") : null;
    const cook = cookNeed(o.inventory);
    const items: Chore[] = itemNeeds(o.inventory, o.freeSlots).map((n) => ({ kind: "gather", ...n }));
    // tools come first while it isn't hungry yet: a sword and a furnace make the food better
    const rest = [...(cook ? [{ kind: "cook" as const, ...cook }] : []), ...(food ? [food] : [])];
    const at = items[0]?.key === "stone-tools" ? 1 : 0;
    const order = food && o.food <= FOOD_URGENT ? [food, ...items] : [...items.slice(0, at), ...rest, ...items.slice(at)];
    const next = order.find((c) => book.ready(c.key, v.now));
    if (next) return next;
  }
  return pick(chore("wander", "wandering near the group"));
}
