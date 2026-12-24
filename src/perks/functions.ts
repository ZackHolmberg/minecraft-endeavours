/** The datapack's functions (pure): they turn a bot's `/trigger role_perk set <code>` into scores and extra health. */
import { ROLE_NAMES } from "../role/types.js";
import { MAX_LEVEL, ROLE_CODE, TRIGGER, extraHealth } from "./numbers.js";
import { objective } from "./tables.js";

const HEALTH_ID = "role_perks:health";
const HEALTH_NOW = "perk_health";
const HEALTH_NEW = "perk_health_new";

export interface PerkFunctions {
  load: string;
  tick: string;
  sync: string;
}

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

export function perkFunctions(bots: readonly string[]): PerkFunctions {
  for (const b of bots) if (!/^\w{3,16}$/.test(b)) throw new Error(`not a player name: ${b}`);
  const health = objective("survivalist");
  const steps = Array.from({ length: MAX_LEVEL }, (_, i) => i + 1).filter((l) => extraHealth(l) > 0);
  const top = extraHealth(MAX_LEVEL);
  return {
    load: lines(
      `scoreboard objectives add ${TRIGGER} trigger`,
      ...ROLE_NAMES.map((r) => `scoreboard objectives add ${objective(r)} dummy`),
      `scoreboard objectives add ${HEALTH_NOW} dummy`,
      `scoreboard objectives add ${HEALTH_NEW} dummy`,
    ),
    // only the bots are ever enabled, so nobody else can set the trigger
    tick: lines(
      ...bots.flatMap((b) => [
        `execute as @a[name=${b},scores={${TRIGGER}=1..}] run function role_perks:sync`,
        `scoreboard players enable @a[name=${b}] ${TRIGGER}`,
      ]),
    ),
    sync: lines(
      ...ROLE_NAMES.flatMap((r) => {
        const base = ROLE_CODE[r] * 100;
        const mine = `execute if score @s ${TRIGGER} matches ${base + 1}..${base + 99} run scoreboard players`;
        return [
          `scoreboard players set @s ${objective(r)} 0`,
          `${mine} operation @s ${objective(r)} = @s ${TRIGGER}`,
          `${mine} remove @s ${objective(r)} ${base}`,
          `execute if score @s ${objective(r)} matches ${MAX_LEVEL + 1}.. run scoreboard players set @s ${objective(r)} ${MAX_LEVEL}`,
        ];
      }),
      `scoreboard players set @s ${TRIGGER} 0`,
      `scoreboard players set @s ${HEALTH_NEW} 0`,
      ...steps.map((l) => `execute if score @s ${health} matches ${l} run scoreboard players set @s ${HEALTH_NEW} ${extraHealth(l)}`),
      // left alone when it is right already: taking the bonus off for a moment would cost the health above 20
      `scoreboard players set @s ${HEALTH_NOW} 0`,
      `execute store result score @s ${HEALTH_NOW} run attribute @s minecraft:max_health modifier value get ${HEALTH_ID}`,
      `execute if score @s ${HEALTH_NOW} = @s ${HEALTH_NEW} run return 0`,
      `attribute @s minecraft:max_health modifier remove ${HEALTH_ID}`,
      ...Array.from({ length: top }, (_, i) => i + 1).map((h) => `execute if score @s ${HEALTH_NEW} matches ${h} run attribute @s minecraft:max_health modifier add ${HEALTH_ID} ${h} add_value`),
    ),
  };
}
