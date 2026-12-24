/**
 * Role levels and what they give (v2/ROLE_PERKS.md). Needs the datapack on the test server (`npm run perks:install`; a
 * world reset puts it back by itself). The odds are measured without a model by `npm run perks:check`; these play it through.
 */
import { blockOf, box, flattenPad } from "../helpers.js";
import type { Scenario, ScenarioCtx, Vec3 } from "../types.js";
import { check, chores, mob, naturalSpawns, near, roleEvents, until, verdict } from "./role.js";

const MIN = 60_000;
const base = { tier: 3, category: "role", suite: "perks", site: "plains", check } as const;
/** role-levels.json of a bot that has come this far. */
const levels = (xp: Record<string, number>) => ({ "role-levels.json": { xp } });
const TOP = 1350;

const num = (text: string, re: RegExp): number => Number(re.exec(text)?.[1] ?? NaN);
const perk = async (ctx: ScenarioCtx, role: string): Promise<number> => num(await ctx.rcon(`scoreboard players get ${ctx.bot} perk_${role}`), /has (-?\d+)/);
/** Raw iron of both: the bot hands over what was asked for. */
const iron = async (ctx: ScenarioCtx): Promise<number> => ((await ctx.inventory(ctx.bot)).get("raw_iron") ?? 0) + ((await ctx.inventory(ctx.tester)).get("raw_iron") ?? 0);
const maxHealth = async (ctx: ScenarioCtx): Promise<number> => num(await ctx.rcon(`attribute ${ctx.bot} minecraft:max_health get`), /is ([\d.]+)/);
const xp = (ctx: ScenarioCtx, why: string): number => ctx.events("role_xp").filter((e) => e.why === why).reduce((n, e) => n + Number(e.xp), 0);
const roleSet = async (ctx: ScenarioCtx, text: string, times = 1): Promise<boolean> => {
  await ctx.say(text);
  return (await until(ctx, 45_000, async () => ctx.eventCount("skill", (e) => e.skill === "setRole" && e.ok === true) >= times)) !== null;
};
const kit = async (ctx: ScenarioCtx): Promise<void> => {
  for (const [item, n] of [["stone_sword", 1], ["iron_pickaxe", 1], ["stone_axe", 1], ["cobblestone", 64], ["oak_log", 16], ["dirt", 32], ["bread", 16]] as const) await ctx.give(ctx.bot, item, n);
};

const ore: Scenario = {
  ...base,
  id: "perks.miner_ore",
  title: "A level 10 miner gets more iron than it breaks ore; as nothing it doesn't; it knows its level",
  timeoutMs: 6 * MIN,
  botMemory: levels({ miner: TOP }),
  async setup(ctx) {
    await naturalSpawns(ctx, false);
    await flattenPad(ctx, blockOf(ctx.site), 8);
    await kit(ctx);
  },
  async run(ctx) {
    const c = blockOf(ctx.site);
    if (!(await roleSet(ctx, "steve, be our miner please, this right here is your home"))) return verdict(ctx, [false, "the role was never switched on"]);
    const set = await until(ctx, 15_000, async () => (await perk(ctx, "miner")) === 10);
    const wall = box({ x: c.x + 3, y: c.y, z: c.z - 6 }, { x: c.x + 3, y: c.y + 1, z: c.z + 6 });
    await ctx.fill(wall, "iron_ore");
    await ctx.rcon(`clear ${ctx.tester}`);
    const size = 26;
    await until(ctx, 15_000, async () => (await ctx.countBlocks(wall, "iron_ore")) === size); // until the Tester sees it
    await ctx.say("steve, get 16 raw iron from the ore right here");
    await ctx.tp(ctx.tester, await near(ctx, ctx.tester, -16, 0)); // or it picks up what the bot digs
    const got = await until(ctx, 2 * MIN, async () => { await ctx.sleep(1500); return (await iron(ctx)) >= 16; });
    await ctx.waitForDone();
    const broken = size - (await ctx.countBlocks(wall, "iron_ore"));
    const have = await iron(ctx);
    const asked = xp(ctx, "request");
    const answer = ctx.waitForBotChat(/\b(10|ten)\b/i, 40_000);
    await ctx.say("steve, what level are you?");
    const said = await answer;
    await roleSet(ctx, "steve, stop being a miner, just stand by", 2);
    const off = await until(ctx, 15_000, async () => (await perk(ctx, "miner")) === 0);
    verdict(ctx,
      [set !== null, `server ${set === null ? "never got" : "has"} level 10`],
      [got !== null && broken > 0 && have > broken, `${have} raw iron from ${broken} ore`],
      [asked > 0, `${asked} XP for the request`],
      [said !== null, said ? `says "${said}"` : "didn't say its level"],
      [off !== null, off === null ? "still has the perk without the role" : "perk gone with the role"]);
  },
};

const levelUp: Scenario = {
  ...base,
  id: "perks.level_up",
  title: "A finished request takes a survivalist to level 2: the server knows, and it says so once",
  timeoutMs: 4 * MIN,
  botMemory: levels({ survivalist: 29 }),
  async setup(ctx) {
    await naturalSpawns(ctx, false);
    await flattenPad(ctx, blockOf(ctx.site), 8);
    await kit(ctx);
  },
  async run(ctx) {
    if (!(await roleSet(ctx, "steve, come hang out with us and do your own thing"))) return verdict(ctx, [false, "the role was never switched on"]);
    const first = await until(ctx, 15_000, async () => (await perk(ctx, "survivalist")) === 1);
    await ctx.say("steve, craft me 4 ladders");
    const up = await until(ctx, 90_000, async () => roleEvents(ctx, "level_up") > 0);
    const said = await ctx.waitForBotChat(/level|lvl/i, 40_000);
    await ctx.sleep(10_000);
    verdict(ctx,
      [first !== null, first === null ? "never level 1 on the server" : "level 1 first"],
      [up !== null && roleEvents(ctx, "level_up") === 1, `${roleEvents(ctx, "level_up")} level-ups`],
      [(await perk(ctx, "survivalist")) === 2, `level ${await perk(ctx, "survivalist")} on the server`],
      [said !== null, said ? `said "${said}"` : "didn't mention it"]);
  },
};

const hearts: Scenario = {
  ...base,
  id: "perks.hearts",
  title: "A level 10 survivalist has 12 hearts, heals past 10, keeps them after dying, and still backs off at 8 health",
  timeoutMs: 5 * MIN,
  botMemory: levels({ survivalist: TOP }),
  async setup(ctx) {
    await naturalSpawns(ctx, false);
    await flattenPad(ctx, blockOf(ctx.site), 8);
    await kit(ctx);
  },
  async run(ctx) {
    if (!(await roleSet(ctx, "steve, come hang out with us and do your own thing"))) return verdict(ctx, [false, "the role was never switched on"]);
    const has = await until(ctx, 15_000, async () => (await maxHealth(ctx)) === 24);
    await ctx.rcon(`effect give ${ctx.bot} minecraft:saturation 5 4`);
    await ctx.rcon(`effect give ${ctx.bot} minecraft:regeneration 12 2`);
    const healed = await until(ctx, 30_000, async () => (await ctx.health(ctx.bot)) > 23);

    await ctx.rcon(`effect clear ${ctx.bot}`);
    await ctx.rcon(`damage ${ctx.bot} ${Math.max(1, (await ctx.health(ctx.bot)) - 7)} minecraft:generic`);
    const p: Vec3 = await near(ctx, ctx.bot, 5, 0);
    await ctx.setTime(14_000);
    const since = Date.now();
    await mob(ctx, "zombie", "brute", p);
    const fled = await until(ctx, 20_000, async () => ctx.events("role_chore").some((e) => e.phase === "start" && Number(e.at) >= since && /getting away/.test(String(e.label))));
    await ctx.rcon("kill @e[tag=eval_role]");
    await ctx.setTime(1000);

    await ctx.rcon(`execute at ${ctx.tester} run spawnpoint ${ctx.bot}`);
    await ctx.rcon(`kill ${ctx.bot}`);
    await ctx.sleep(1500);
    const again = await until(ctx, 20_000, async () => (await maxHealth(ctx)) === 24);
    verdict(ctx,
      [has !== null, `max health ${has === null ? "never became" : "is"} 24`],
      [healed !== null, healed === null ? "didn't heal past 20" : "healed to 24"],
      [fled !== null, fled === null ? `stood its ground at 7 health (${chores(ctx, "guard", since)} guard chores)` : "backed off at 7 health"],
      [again !== null, again === null ? "lost the hearts by dying" : "has them again after dying"]);
  },
};

export const perks: Scenario[] = [ore, levelUp, hearts];
