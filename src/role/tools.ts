/** The `setRole` skill: switch the bot's standing role on or off, and tell it where its farm or its home is. */
import type { Bot } from "mineflayer";
import { groundBelow } from "../jobs/tools.js";
import { getCurrentConversationPartner } from "../orchestrator/chat-router.js";
import { isCreative } from "../skills/game-mode.js";
import type { SkillResult } from "../skills/types.js";
import { getRole } from "./registry.js";
import { ROLE_NAMES, type P3, type RoleName } from "./types.js";

export interface SetRoleParams {
  role: RoleName | "none";
  /** Farmer: where to farm. Miner: its home, where the ores go. "here" = where the player stands. */
  at?: "here" | P3;
}

const REPLY = "Reply with one short line and end your turn.";
const at3 = (p: P3): string => `${p.x}, ${p.y}, ${p.z}`;

/** Where the player who asked stands; the bot's own spot when nobody did. Null = they're out of sight. */
function hereOf(bot: Bot): P3 | null {
  const who = getCurrentConversationPartner(bot.username);
  const from = who && bot.players[who] ? bot.players[who]?.entity?.position : bot.entity.position;
  return from ? groundBelow(bot, { x: Math.floor(from.x), y: Math.floor(from.y), z: Math.floor(from.z) }) : null;
}

export async function setRole(bot: Bot, { role, at }: SetRoleParams): Promise<SkillResult> {
  const ctl = getRole(bot.username);
  if (!ctl) return { ok: false, message: "roles aren't available right now" };
  if (role !== "none" && !ROLE_NAMES.includes(role)) return { ok: false, message: `role must be one of none, ${ROLE_NAMES.join(", ")}; got "${role}"` };
  if (role === "none") {
    const was = ctl.role();
    await ctl.setRole(null);
    return { ok: true, message: was ? `stopped being a ${was}; you now only do what players ask` : "no role was on" };
  }
  if (isCreative(bot)) return { ok: false, message: "you're in creative mode: there is nothing to survive. This role only works in survival." };
  let spot: P3 | null = null;
  if (at && role !== "survivalist") {
    spot = at === "here" ? hereOf(bot) : { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
    if (!spot) return { ok: false, message: "you can't see the player, so you don't know where 'here' is: ask them for the coordinates, or to come to you" };
  }
  await ctl.setRole(role, spot);
  return { ok: true, message: `${describe(role, spot, ctl.place())} ${REPLY}` };
}

function describe(role: RoleName, spot: P3 | null, place: string | null): string {
  if (role === "farmer") {
    return spot
      ? `you're now a farmer: you'll lay out your field at ${at3(spot)} and look after it by yourself, in the background.`
      : `you're now a farmer: ${place ? `${place}; you carry on there` : "you pick good land yourself, lay out a field and look after it"}, in the background.`;
  }
  if (role === "miner") {
    if (spot) return `you're now a miner with your home at ${at3(spot)}: you mine nearby and bring everything back there, in the background.`;
    return place ? `you're now a miner: ${place}; you carry on there in the background.` : "you're now a miner, but you have no home yet: ask the player where to bring your ores (they can stand there and say so). Until you know, you only make your tools.";
  }
  return "you're now a survivalist: you stay near the group and keep yourself useful on your own, in the background.";
}
