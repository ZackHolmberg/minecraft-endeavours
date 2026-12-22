/** The shield in the off hand: up between the bot's own blows, and against a creeper it can't get clear of. */
import type { Bot } from "mineflayer";

const OFF_HAND = 45;
/** The server only counts a shield as raised after a quarter of a second: shorter than this isn't worth lifting it. */
export const RAISE_WORTH_MS = 300;

export class Shield {
  private up = false;
  constructor(private readonly bot: Bot) {}

  get held(): boolean {
    return this.bot.inventory.slots[OFF_HAND]?.name === "shield";
  }

  get raised(): boolean {
    return this.up;
  }

  /** Take it in the off hand if there is one in the bag and that hand is free. */
  async arm(): Promise<void> {
    if (this.bot.inventory.slots[OFF_HAND]) return;
    const it = this.bot.inventory.items().find((i) => i.name === "shield");
    if (it) await this.bot.equip(it, "off-hand").catch(() => {});
  }

  /** It only covers the front: look at the attacker first. */
  raise(): void {
    if (this.up || !this.held) return;
    this.bot.activateItem(true);
    this.up = true;
  }

  lower(): void {
    if (!this.up) return;
    this.bot.deactivateItem();
    this.up = false;
  }
}
