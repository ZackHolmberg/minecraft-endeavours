/** The `setRole` skill: switch the bot's standing role on or off. */
import type { Bot } from "mineflayer";
import { isCreative } from "../skills/game-mode.js";
import type { SkillResult } from "../skills/types.js";
import { getRole } from "./registry.js";
import { ROLE_NAMES, type RoleName } from "./types.js";

export interface SetRoleParams {
  role: RoleName | "none";
}

export async function setRole(bot: Bot, { role }: SetRoleParams): Promise<SkillResult> {
  const ctl = getRole(bot.username);
  if (!ctl) return { ok: false, message: "roles aren't available right now" };
  if (role !== "none" && !ROLE_NAMES.includes(role)) return { ok: false, message: `role must be one of none, ${ROLE_NAMES.join(", ")}; got "${role}"` };
  if (role === "none") {
    const was = ctl.role();
    await ctl.setRole(null);
    return { ok: true, message: was ? `stopped being a ${was}; you now only do what players ask` : "no role was on" };
  }
  if (isCreative(bot)) return { ok: false, message: "you're in creative mode: there is nothing to survive. This role only works in survival." };
  await ctl.setRole(role);
  return { ok: true, message: `you're now a ${role}: you stay near the group and keep yourself useful on your own, in the background. Reply with one short line and end your turn.` };
}
