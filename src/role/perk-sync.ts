/**
 * Tells the server which role is on and at what level, with the one command an ordinary player may use for it
 * (`/trigger`, see src/perks). The datapack does the rest. Without the datapack nothing changes but a line in the log.
 */
import type { Bot } from "mineflayer";
import { TRIGGER } from "../perks/numbers.js";

const REPLY_MS = 3_000;
const RETRY_MS = 1_500;
const TRIES = 4;
/** After a (re)spawn, before the first try. */
const SETTLE_MS = 2_000;

export type Reply = "set" | "not_yet" | "missing";

/** What the server said to `/trigger`; null for any other line. */
export function readReply(line: string): Reply | null {
  if (line.includes("Triggered") && line.includes(TRIGGER)) return "set";
  if (/cannot trigger this objective/i.test(line)) return "not_yet"; // enabled on the server tick after joining
  if (/unknown (scoreboard )?objective|only trigger objectives|unknown or incomplete command|incorrect argument/i.test(line)) return "missing";
  return null;
}

export class PerkSync {
  /** Null until the server answered. */
  installed: boolean | null = null;
  private running = false;
  private again = false;
  private gone = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly bot: Bot,
    private readonly username: string,
    private readonly value: () => number,
  ) {
    // also after a death: that takes the extra hearts away
    bot.on("spawn", () => this.soon());
    bot.once("end", () => {
      this.gone = true;
      clearTimeout(this.timer);
    });
    if (bot.entity) this.soon();
  }

  private soon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.push(), SETTLE_MS);
  }

  /** Send the current value; calls while one is on its way are folded into one more. */
  async push(): Promise<void> {
    this.again = true;
    if (this.running) return;
    this.running = true;
    try {
      while (this.again && !this.gone) {
        this.again = false;
        await this.send();
      }
    } finally {
      this.running = false;
    }
  }

  private async send(): Promise<void> {
    for (let i = 0; i < TRIES && !this.gone; i++) {
      const value = this.value();
      const answer = this.reply();
      this.bot.chat(`/trigger ${TRIGGER} set ${value}`);
      const r = await answer;
      if (r === "missing") {
        if (this.installed !== false) console.log(`[${this.username}] role perks: the datapack isn't on this server (npm run perks:install); levels are kept, without the bonuses`);
        this.installed = false;
        return;
      }
      if (r !== "not_yet") {
        // no answer at all: the server may have command feedback switched off
        if (r === "set") this.installed = true;
        console.log(`[${this.username}] role perks: set to ${value}${r === "set" ? "" : " (no answer)"}`);
        return;
      }
      await new Promise((ok) => setTimeout(ok, RETRY_MS));
    }
    if (!this.gone) {
      this.installed = false;
      console.warn(`[${this.username}] role perks: the server doesn't let me set them; is ${this.username} in the datapack? (npm run perks:install)`);
    }
  }

  private reply(): Promise<Reply | null> {
    return new Promise((resolve) => {
      const done = (r: Reply | null): void => {
        clearTimeout(timer);
        this.bot.off("messagestr", hear);
        resolve(r);
      };
      const hear = (line: string, position?: string): void => {
        const r = position === "chat" ? null : readReply(line);
        if (r) done(r);
      };
      const timer = setTimeout(() => done(null), REPLY_MS);
      this.bot.on("messagestr", hear);
    });
  }
}
