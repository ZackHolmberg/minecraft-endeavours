/**
 * Role contract (v2/SURVIVALIST.md). A role is a standing controller above the job runner: it keeps picking small,
 * bounded chores and runs each as an ordinary job, so a player's request pre-empts it the way it pre-empts any job.
 * Everything here is TypeScript on a tick; Haiku only hears about a few rate-limited events.
 */
import type { P3 } from "../jobs/follow.js";
import type { Goal } from "../planner/types.js";

export type { P3 };

export type RoleName = "survivalist" | "farmer" | "miner";
export const ROLE_NAMES: readonly RoleName[] = ["survivalist", "farmer", "miner"];

export type ChoreKind =
  | "guard" | "return" | "pickup" | "food" | "cook" | "gather" | "wander" | "sleep" | "inside" | "tidy"
  // roles tied to a place (v2/FARMER_MINER.md)
  | "home" | "night" | "store" | "rest"
  | "survey" | "plot" | "tend" | "house" | "furnish" | "forage" | "fence"
  | "mine";

/** One thing the role decided to do next. `key` names it for back-off bookkeeping (one failing chore must not block the others). */
export interface Chore {
  kind: ChoreKind;
  key: string;
  /** For the context line and the log: "wandering near the group". */
  label: string;
  /** gather: what to end up holding. */
  goals?: Goal[];
  /** pickup: where. */
  at?: P3;
  /** tidy: what to throw out. */
  drops?: Array<{ item: string; count: number }>;
  /** Back-off after a failure, when it isn't the usual one: first wait and longest wait, in ms. */
  backoff?: readonly [baseMs: number, maxMs: number];
  /** Not again for this long after it succeeded. */
  restMs?: number;
}

/** A human the role can see right now. */
export interface SeenPlayer {
  name: string;
  pos: P3;
}

/** What the controller reads from the live bot each tick. */
export interface RoleObs {
  self: P3;
  health: number;
  food: number;
  /** Humans in view (bots and spectators left out). */
  visible: SeenPlayer[];
  /** Names of humans on the server, in view or not. */
  online: string[];
  /** Who the bot is talking with (recent conversation partner), or null. */
  partner: string | null;
  /** Item name → count, worn armor included. */
  inventory: Record<string, number>;
  freeSlots: number;
  /** Pieces of food in the bag. */
  foodHeld: number;
  /** Food lying on the ground close by (somebody may have tossed it over). */
  foodOnGround: P3 | null;
  /** Seeds and the like lying close by (for the farmer). */
  seedsOnGround?: P3 | null;
  /** Players in view who are in bed. */
  inBed: string[];
  /** At night, when the players are inside a building: whether the bot is in there with them. */
  shelter: "in" | "go_in" | null;
  sleeping: boolean;
  creative: boolean;
}
