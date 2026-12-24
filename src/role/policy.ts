/**
 * What makes one role different from another. The RoleController ticks, pauses for players, guards, and starts and ends
 * chores for all of them; a policy says what the role is tied to, what to do next and what the model should hear.
 */
import type { ChoreWork } from "../jobs/runner.js";
import type { Job } from "../jobs/types.js";
import type { ChoreBook, RoleView } from "./chores.js";
import type { Chore, P3, RoleName, RoleObs } from "./types.js";

/** A line for the model. `wait`: hold off with the next chore this tick, an answer may come. */
export interface RoleNote {
  event: string;
  text: string;
  wait?: boolean;
}

/** What the controller knows on every tick, whatever the role. */
export interface TickInput {
  now: number;
  obs: RoleObs;
  lastTalkAt: number;
  /** What the role's own chores brought in and is still in the bag. */
  gained: Readonly<Record<string, number>>;
}

export interface RolePolicy {
  readonly name: RoleName;
  /** Fights for the players around it (true), or only for itself. */
  readonly guardsPlayers: boolean;
  /** Points out finds near the players. */
  readonly notices: boolean;
  /** Once per tick, before anything else. */
  view(input: TickInput): RoleView;
  /** Events that are due whatever the bot is doing. */
  notes(view: RoleView, busy: boolean): RoleNote[];
  /** Events for a free moment, right before the next chore is picked. */
  idleNotes(view: RoleView, book: ChoreBook): RoleNote[];
  select(view: RoleView, book: ChoreBook): Chore | null;
  /** Something worth dropping the running chore for. */
  preempt(view: RoleView, book: ChoreBook, running: Chore): Chore | null;
  /** What it is doing between chores, for the context line. */
  idleText(view: RoleView): string;
  /** After a chore ended; may return an event. */
  ended?(chore: Chore, job: Job, now: number): RoleNote | null;
  /** The bot-bound work of its chores; without it the controller's default is used. */
  work?(chore: Chore, view: RoleView): ChoreWork | undefined;
  /** Where its farm / home is, for the context line. */
  place?(): string | null;
  /** The role was switched on (again), possibly with a spot. */
  start(at: P3 | null): void;
}
