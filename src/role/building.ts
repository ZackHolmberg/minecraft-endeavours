/** Is the group building something right now? (pure) Judged by the building blocks that appear right next to its members. */
import { isCraftedBlockName } from "../skills/structure-guard.js";
import { dist3 } from "./group.js";
import type { P3 } from "./types.js";

const REACH = 6;
export const BUILDING_WINDOW_MS = 90_000;
export const BUILDING_MIN_BLOCKS = 8;
const AIRY = /^(air|cave_air|void_air|water|short_grass|tall_grass|snow)$/;

export class BuildWatch {
  private times: number[] = [];
  /** Chests the players put down themselves: no find. */
  readonly ownChests = new Set<string>();

  note(before: string | null, after: string, pos: P3, members: readonly { pos: P3 }[], now: number): void {
    if (before !== null && !AIRY.test(before)) return;
    if (!isCraftedBlockName(after) && after !== "chest" && after !== "cobblestone") return;
    if (!members.some((m) => dist3(m.pos, pos) <= REACH)) return;
    if (after === "chest") this.ownChests.add(cell(pos));
    this.times.push(now);
    if (this.times.length > BUILDING_MIN_BLOCKS) this.times.shift();
  }

  building(now: number): boolean {
    return this.times.length >= BUILDING_MIN_BLOCKS && now - this.times[0]! <= BUILDING_WINDOW_MS;
  }
}

export const cell = (p: P3): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
