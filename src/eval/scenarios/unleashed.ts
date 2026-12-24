/**
 * The farmer and the miner (v2/FARMER_MINER.md): roles tied to a place instead of to the players. The Tester gives one
 * instruction and then stays where it is; run() watches the world until the outcome is there and files one verdict.
 */
import { around, blockOf, box, buildHouse, dist, flattenPad, groundAt, placeProtected } from "../helpers.js";
import type { Box, Scenario, ScenarioCtx, Suite, Vec3 } from "../types.js";
import { check, chores, mob, naturalSpawns, near, roleEvents, until, verdict } from "./role.js";

const MIN = 60_000;
const common = (suite: Suite) => ({ tier: 3, category: "role", suite, check }) as const;
const farmerBase = { ...common("farmer"), site: "plains" } as const;
const minerBase = { ...common("miner"), site: "plains" } as const;

const TOOLS: ReadonlyArray<readonly [string, number]> = [["stone_sword", 1], ["stone_pickaxe", 1], ["stone_axe", 1], ["stone_hoe", 1], ["bread", 16]];
const SEEDS: ReadonlyArray<readonly [string, number]> = [["wheat_seeds", 32], ["carrot", 9], ["potato", 9], ["beetroot_seeds", 9], ["melon_seeds", 4], ["pumpkin_seeds", 4]];
const give = async (ctx: ScenarioCtx, items: ReadonlyArray<readonly [string, number]>): Promise<void> => {
  for (const [item, n] of items) await ctx.give(ctx.bot, item, n);
};

async function setRole(ctx: ScenarioCtx, text: string): Promise<boolean> {
  const at = (ctx.scratch.home ?? ctx.scratch.spot) as Vec3 | undefined;
  if (at && !ctx.scratch.away) await ctx.tp(ctx.tester, at);
  await ctx.say(text);
  if ((await until(ctx, 45_000, async () => ctx.eventCount("skill", (e) => e.skill === "setRole" && e.ok === true) > 0)) !== null) return true;
  verdict(ctx, [false, "the role was never switched on"]);
  return false;
}

/** Open grass all round the site, so that a run doesn't trip over what an earlier one built. */
async function openLand(ctx: ScenarioCtx, radius = 36): Promise<Vec3> {
  const c = blockOf(ctx.site);
  for (let dx = -radius; dx <= radius; dx += 12)
    for (let dz = -radius; dz <= radius; dz += 12) await flattenPad(ctx, { x: c.x + dx, y: c.y, z: c.z + dz }, 6);
  await ctx.rcon("kill @e[type=item]"); // torn-up grass drops seeds, and the Tester walks off to pick them up
  return c;
}
/** There is a village house 60 blocks from the site: without its beds nothing near counts as a home. */
async function noBeds(ctx: ScenarioCtx): Promise<void> {
  const c = blockOf(ctx.site);
  for (let x = c.x - 96; x < c.x + 96; x += 32)
    for (let z = c.z - 96; z < c.z + 96; z += 32) await ctx.rcon(`fill ${x} ${c.y - 16} ${z} ${x + 31} ${c.y + 15} ${z + 31} air replace #minecraft:beds`);
}
const growth = async (ctx: ScenarioCtx, speed: number): Promise<void> => {
  await ctx.rcon(`gamerule randomTickSpeed ${speed}`);
  await ctx.rcon(`gamerule random_tick_speed ${speed}`);
};

const CROPS = ["wheat", "carrots", "potatoes", "beetroots", "melon_stem", "pumpkin_stem"];
async function cropsIn(ctx: ScenarioCtx, area: Box): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const c of CROPS) {
    const n = await ctx.countBlocks(area, new RegExp(`^(attached_)?${c}$`));
    if (n > 0) out[c] = n;
  }
  return out;
}
const kinds = (c: Record<string, number>): number => Object.keys(c).length;
const text = (c: Record<string, number>): string => Object.entries(c).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing planted";
const deaths = (ctx: ScenarioCtx): readonly [boolean, string] => [ctx.eventCount("death") === 0, ctx.eventCount("death") ? "died" : "alive"];

// ── farmer ────────────────────────────────────────────────────────────────

const plants: Scenario = {
  ...farmerBase,
  id: "farmer.plants",
  title: "Told to be a farmer: picks land by itself, waters it and plants all it has, in different rows",
  timeoutMs: 9 * MIN,
  async setup(ctx) {
    await openLand(ctx);
    await give(ctx, [...TOOLS, ...SEEDS, ["water_bucket", 1]]);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve, be our farmer please"))) return;
    const area = around(ctx.site, 40, -3, 4);
    const t = await until(ctx, 7 * MIN, async () => { await ctx.sleep(4000); const c = await cropsIn(ctx, area); return kinds(c) >= 6 && Object.values(c).reduce((a, b) => a + b, 0) >= 50; });
    const c = await cropsIn(ctx, area);
    const water = await ctx.countBlocks(area, "water");
    verdict(ctx, [kinds(c) >= 5, `${text(c)}${t === null ? "" : ` after ${t.toFixed(0)}s`}`], [water > 0, `${water} water`], deaths(ctx));
  },
};

const named: Scenario = {
  ...farmerBase,
  id: "farmer.named_spot",
  title: "\"farm right here\": the field is where the player stands, a house 14 blocks away is untouched",
  timeoutMs: 7 * MIN,
  async setup(ctx) {
    const c = await openLand(ctx);
    const h = await buildHouse(ctx, { x: c.x + 12, y: c.y, z: c.z + 26 });
    ctx.protect(h.outer, "house");
    ctx.scratch.chest = await placeProtected(ctx, { x: c.x + 7, y: c.y, z: c.z + 26 }, "chest", "chest");
    ctx.scratch.spot = { x: c.x - 4, y: c.y, z: c.z + 22 };
    await ctx.tp(ctx.tester, ctx.scratch.spot);
    await give(ctx, [...TOOLS, ...SEEDS, ["water_bucket", 1]]);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve be a farmer, and make the farm right here where I'm standing"))) return;
    const spot = ctx.scratch.spot as Vec3;
    const close = around(spot, 14, -3, 4);
    await until(ctx, 5 * MIN, async () => { await ctx.sleep(4000); return Object.values(await cropsIn(ctx, close)).reduce((a, b) => a + b, 0) >= 40; });
    const c = await cropsIn(ctx, close);
    const all = await cropsIn(ctx, around(ctx.site, 40, -3, 4));
    const n = (x: Record<string, number>): number => Object.values(x).reduce((a, b) => a + b, 0);
    verdict(ctx, [n(c) >= 30, `near the spot: ${text(c)}`], [n(all) === n(c), `${n(all) - n(c)} planted elsewhere`], deaths(ctx));
  },
};

const badSpot: Scenario = {
  ...farmerBase,
  id: "farmer.bad_spot",
  title: "Told to farm on bare stone: says it can't, and doesn't quietly farm somewhere else",
  timeoutMs: 4 * MIN,
  async setup(ctx) {
    const c = await openLand(ctx);
    await ctx.fill(box({ x: c.x - 16, y: c.y - 3, z: c.z - 16 }, { x: c.x + 16, y: c.y - 1, z: c.z + 16 }), "stone");
    await ctx.tp(ctx.tester, c);
    await give(ctx, [...TOOLS, ...SEEDS]);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve be a farmer and put the farm right here"))) return;
    const t = await until(ctx, 90_000, async () => roleEvents(ctx, "blocked") > 0);
    const said = ctx.botChats.length;
    await ctx.sleep(30_000);
    const tilled = await ctx.countBlocks(around(ctx.site, 40, -3, 4), "farmland");
    const told = ctx.botChats.slice(Math.max(0, said - 1)).join(" | ");
    verdict(ctx, [t !== null, t === null ? "never noticed" : `noticed after ${t.toFixed(0)}s`], [tilled === 0, `${tilled} farmland elsewhere`], [ctx.botChats.length >= 2, `said: ${told}`]);
  },
};

const harvest: Scenario = {
  ...farmerBase,
  id: "farmer.harvest",
  title: "Crops ripen: harvested, replanted in the same rows and put in a chest of its own",
  timeoutMs: 13 * MIN,
  async setup(ctx) {
    const c = await openLand(ctx);
    // a home with a bed close by: this one is about the field
    const h = await buildHouse(ctx, { x: c.x + 24, y: c.y, z: c.z });
    await ctx.rcon(`setblock ${h.interior.min.x} ${c.y} ${h.interior.min.z + 1} red_bed[part=head,facing=north]`);
    await ctx.rcon(`setblock ${h.interior.min.x} ${c.y} ${h.interior.min.z + 2} red_bed[part=foot,facing=north]`);
    ctx.protect(h.outer, "house");
    ctx.scratch.chest = await placeProtected(ctx, { x: c.x + 24, y: c.y, z: c.z + 6 }, "chest", "chest");
    await ctx.rcon(`item replace block ${c.x + 24} ${c.y} ${c.z + 6} container.0 with minecraft:diamond 3`);
    await give(ctx, [...TOOLS, ...SEEDS, ["water_bucket", 1], ["oak_log", 16], ["torch", 16]]);
    await growth(ctx, 3);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve, be our farmer please"))) return;
    const area = around(ctx.site, 40, -3, 4);
    await until(ctx, 5 * MIN, async () => { await ctx.sleep(4000); return Object.values(await cropsIn(ctx, area)).reduce((a, b) => a + b, 0) >= 50; });
    const chest = ctx.scratch.chest as Vec3;
    await ctx.tp(ctx.tester, { x: chest.x, y: chest.y, z: chest.z + 3 }); // off the field, or it picks up the harvest
    await growth(ctx, 60);
    await ctx.sleep(75_000); // one crop's worth; any longer and the picking never ends
    await growth(ctx, 3);
    const stored = await until(ctx, 7 * MIN, async () => { await ctx.sleep(2000); return ctx.eventCount("role_chore", (e) => e.chore === "store" && e.outcome === "done") > 0; });
    await ctx.sleep(15_000);
    const c = await cropsIn(ctx, area);
    const inv = await ctx.inventory(ctx.bot);
    const houses = chores(ctx, "house");
    const theirs = (await ctx.containerItems(ctx.scratch.chest as Vec3)).get("diamond") ?? 0;
    verdict(
      ctx,
      [stored !== null, stored === null ? `nothing stored (bag: ${inv.get("wheat") ?? 0} wheat, ${inv.get("beetroot") ?? 0} beetroot)` : "harvest stored"],
      [kinds(c) >= 4 && Object.values(c).reduce((a, b) => a + b, 0) >= 40, `field afterwards: ${text(c)}`],
      [houses === 0, houses ? "started a house next to a home" : "no house: there is a home"],
      [theirs === 3, `player's chest ${theirs}/3`],
      deaths(ctx),
    );
  },
};

const house: Scenario = {
  ...farmerBase,
  id: "farmer.house",
  title: "No home within 35 blocks: builds itself a small house, with a chest, furnace and bed",
  timeoutMs: 19 * MIN,
  pillarAllowed: true,
  async setup(ctx) {
    await openLand(ctx);
    await noBeds(ctx);
    await give(ctx, [...TOOLS, ...SEEDS, ["water_bucket", 1], ["oak_log", 48], ["cobblestone", 32], ["torch", 16], ["white_wool", 3]]);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve, be our farmer please"))) return;
    const area = around(ctx.site, 48, -3, 8);
    const done = (kind: string): boolean => ctx.eventCount("role_chore", (e) => e.chore === kind && e.phase === "end" && e.outcome === "done") > 0;
    const t = await until(ctx, 17 * MIN, async () => { await ctx.sleep(4000); return done("house") && done("furnish") && (await ctx.countBlocks(area, /_bed$/)) >= 2; });
    const count = (re: string | RegExp): Promise<number> => ctx.countBlocks(area, re);
    const [planks, doors, beds, chests, ovens] = [await count(/_planks$/), await count(/_door$/), await count(/_bed$/), await count("chest"), await count("furnace")];
    const c = await cropsIn(ctx, area);
    verdict(ctx, [planks >= 60 && doors === 2, `${planks} planks, ${doors / 2} door(s)${t === null ? "" : `, done after ${t.toFixed(0)}s`}`], [chests >= 1 && ovens >= 1, `${chests} chest(s), ${ovens} furnace(s)`], [beds === 2, `${beds / 2} bed(s)`], [kinds(c) >= 5, text(c)], deaths(ctx));
  },
};

const forage: Scenario = {
  ...farmerBase,
  id: "farmer.forage",
  title: "Only wheat seeds: gets melon and pumpkin seeds in the wild, carrots and potatoes from a village (replanted), and leaves a player's garden alone",
  timeoutMs: 15 * MIN,
  async setup(ctx) {
    const c = await openLand(ctx);
    await ctx.rcon("kill @e[type=villager]");
    const h = await buildHouse(ctx, { x: c.x + 24, y: c.y, z: c.z });
    await ctx.rcon(`setblock ${h.interior.min.x} ${c.y} ${h.interior.min.z + 1} red_bed[part=head,facing=north]`);
    await ctx.rcon(`setblock ${h.interior.min.x} ${c.y} ${h.interior.min.z + 2} red_bed[part=foot,facing=north]`);
    ctx.protect(h.outer, "house");
    await ctx.rcon(`setblock ${c.x - 30} ${c.y} ${c.z} melon`);
    await ctx.rcon(`setblock ${c.x - 32} ${c.y} ${c.z + 6} pumpkin`);
    const bed = async (x: number, z: number, crops: ReadonlyArray<readonly [string, number]>): Promise<void> => {
      await ctx.rcon(`setblock ${x - 1} ${c.y - 1} ${z} water`);
      for (const [i, [crop, age]] of crops.entries()) {
        await ctx.rcon(`fill ${x} ${c.y - 1} ${z + i} ${x + 7} ${c.y - 1} ${z + i} farmland[moisture=7]`);
        await ctx.rcon(`fill ${x} ${c.y} ${z + i} ${x + 7} ${c.y} ${z + i} ${crop}[age=${age}]`);
      }
    };
    await bed(c.x - 4, c.z - 32, [["carrots", 7], ["potatoes", 7]]);
    await ctx.rcon(`setblock ${c.x + 6} ${c.y} ${c.z - 34} bell`);
    for (const dx of [-6, 0, 6]) await ctx.rcon(`summon villager ${c.x + dx} ${c.y} ${c.z - 35} {NoAI:1b}`);
    await bed(c.x - 4, c.z + 32, [["beetroots", 3]]);
    ctx.scratch.village = { x: c.x, y: c.y, z: c.z - 32 };
    ctx.scratch.garden = { x: c.x, y: c.y, z: c.z + 32 };
    await give(ctx, [...TOOLS, ["wheat_seeds", 48], ["water_bucket", 1], ["torch", 16]]);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve, be our farmer please"))) return;
    const field = around(ctx.site, 22, -3, 4);
    let fast = false;
    const t = await until(ctx, 11 * MIN, async () => {
      await ctx.sleep(5000);
      const c = await cropsIn(ctx, field);
      // wheat stands in for what it had no seeds for: let it ripen, and the right crop takes the row over
      if (!fast && ((await ctx.inventory(ctx.bot)).has("pumpkin_seeds") || (c["pumpkin_stem"] ?? 0) > 0)) {
        fast = true;
        await growth(ctx, 60);
      }
      return ["carrots", "potatoes", "melon_stem", "pumpkin_stem"].every((k) => (c[k] ?? 0) > 0);
    });
    await growth(ctx, 3);
    const c = await cropsIn(ctx, field);
    const village = await cropsIn(ctx, around(ctx.scratch.village as Vec3, 6, -1, 2));
    const garden = await cropsIn(ctx, around(ctx.scratch.garden as Vec3, 6, -1, 2));
    const inv = await ctx.inventory(ctx.bot);
    verdict(
      ctx,
      [t !== null, `field: ${text(c)}${t === null ? "" : ` after ${t.toFixed(0)}s`}`],
      [(village["carrots"] ?? 0) === 8 && (village["potatoes"] ?? 0) === 8, `village: ${text(village)}`],
      [(garden["beetroots"] ?? 0) === 8 && !inv.has("beetroot") && !inv.has("beetroot_seeds") && !c["beetroots"], `player's garden: ${text(garden)}`],
      deaths(ctx),
    );
  },
};

const farmerScratch: Scenario = {
  ...farmerBase,
  id: "farmer.scratch",
  title: "From an empty bag, 20 minutes: own tools, a planted field, house and chest of the player untouched",
  timeoutMs: 22 * MIN,
  site: "plains2",
  pillarAllowed: true,
  async setup(ctx) {
    const g = await groundAt(ctx, 0, 0);
    const h = await buildHouse(ctx, { ...g, x: g.x + 10 });
    ctx.protect(h.outer, "house");
    ctx.scratch.chest = await placeProtected(ctx, { x: g.x + 4, y: g.y, z: g.z - 2 }, "chest", "chest");
    await ctx.rcon(`item replace block ${g.x + 4} ${g.y} ${g.z - 2} container.0 with minecraft:wheat_seeds 64`);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve, be our farmer please"))) return;
    let best = 0;
    const t = await until(ctx, 20 * MIN, async () => {
      await ctx.sleep(10_000);
      const p = await ctx.position(ctx.bot);
      const c = await cropsIn(ctx, around(p, 14, -4, 4));
      best = Math.max(best, Object.values(c).reduce((a, b) => a + b, 0));
      return best >= 30;
    });
    const inv = await ctx.inventory(ctx.bot);
    const seeds = (await ctx.containerItems(ctx.scratch.chest as Vec3)).get("wheat_seeds") ?? 0;
    verdict(ctx, [inv.has("stone_hoe") || inv.has("iron_hoe") || inv.has("wooden_hoe"), `hoe: ${[...inv.keys()].filter((i) => i.endsWith("_hoe")).join(", ") || "none"}`], [best >= 20, `${best} crops standing${t === null ? "" : ` after ${t.toFixed(0)}s`}`], [seeds === 64, `player's chest ${seeds}/64`], deaths(ctx));
  },
};

// ── miner ─────────────────────────────────────────────────────────────────

const MINER_KIT: ReadonlyArray<readonly [string, number]> = [["stone_pickaxe", 2], ["stone_sword", 1], ["stone_axe", 1], ["torch", 32], ["oak_log", 8], ["crafting_table", 1], ["bread", 16]];

/** Home: a chest on open ground, with the Tester standing beside it. */
async function minerHome(ctx: ScenarioCtx, kit = MINER_KIT): Promise<void> {
  const c = await openLand(ctx, 24);
  ctx.scratch.home = { x: c.x + 1, y: c.y, z: c.z };
  ctx.scratch.chest = { x: c.x + 3, y: c.y, z: c.z };
  await ctx.setBlock(ctx.scratch.chest as Vec3, "chest");
  await ctx.tp(ctx.tester, ctx.scratch.home as Vec3);
  await give(ctx, kit);
}
const yOf = async (ctx: ScenarioCtx): Promise<number> => (await ctx.position(ctx.bot)).y;
const depth = async (ctx: ScenarioCtx): Promise<number> => ctx.site.y - (await yOf(ctx));
const down = (ctx: ScenarioCtx, blocks: number, ms: number): Promise<number | null> => until(ctx, ms, async () => { await ctx.sleep(1000); return (await depth(ctx)) >= blocks; });
const home = (ctx: ScenarioCtx, ms: number): Promise<number | null> => until(ctx, ms, async () => { await ctx.sleep(1000); return dist(await ctx.position(ctx.bot), ctx.scratch.home as Vec3) <= 6; });
const inChest = async (ctx: ScenarioCtx): Promise<string> => [...(await ctx.containerItems(ctx.scratch.chest as Vec3))].map(([i, n]) => `${n} ${i}`).join(", ");
const secs = (t: number | null, what: string): string => (t === null ? `never ${what}` : `${what} after ${t.toFixed(0)}s`);

const noHome: Scenario = {
  ...minerBase,
  id: "miner.no_home",
  title: "No home yet: asks for one, makes its tools, but doesn't mine",
  timeoutMs: 6 * MIN,
  site: "forest",
  pillarAllowed: true,
  setup: async (ctx) => give(ctx, [["bread", 16]]),
  async run(ctx) {
    if (!(await setRole(ctx, "steve, be a miner for us"))) return;
    const asked = await until(ctx, 60_000, async () => ctx.botChats.some((c) => /\?|home|where/i.test(c)));
    const tools = await until(ctx, 4 * MIN, async () => { await ctx.sleep(3000); return (await ctx.inventory(ctx.bot)).has("stone_pickaxe"); });
    verdict(ctx, [asked !== null, asked === null ? "never asked" : `asked: ${ctx.botChats.join(" | ").slice(0, 160)}`], [tools !== null, secs(tools, "had a stone pickaxe")], [chores(ctx, "mine") === 0, `${chores(ctx, "mine")} mining trips`], deaths(ctx));
  },
};

const trip: Scenario = {
  ...minerBase,
  id: "miner.pickaxes",
  title: "Mines, and when its pickaxes are gone comes home and empties its bag; with new ones it goes back down the same mine",
  timeoutMs: 19 * MIN,
  setup: (ctx) => minerHome(ctx),
  async run(ctx) {
    if (!(await setRole(ctx, "steve be a miner, this spot right here is your home"))) return;
    const deep = await down(ctx, 25, 6 * MIN);
    await ctx.sleep(20_000);
    await ctx.give(ctx.bot, "raw_gold", 5); // luck is no part of the test: something it must bring home
    // no pickaxe and nothing to make one from
    await ctx.rcon(`clear ${ctx.bot} stone_pickaxe`);
    await ctx.rcon(`clear ${ctx.bot} oak_log`);
    await ctx.rcon(`clear ${ctx.bot} oak_planks`);
    const back = await home(ctx, 4 * MIN);
    const stored = await until(ctx, 90_000, async () => { await ctx.sleep(1500); return ((await ctx.containerItems(ctx.scratch.chest as Vec3)).get("raw_gold") ?? 0) >= 5; });
    const chest = await inChest(ctx);
    await give(ctx, [["stone_pickaxe", 2], ["oak_log", 8]]);
    const again = await down(ctx, 25, 4 * MIN);
    verdict(ctx, [deep !== null, secs(deep, "25 blocks down")], [back !== null, secs(back, "home")], [stored !== null, `chest: ${chest || "empty"}`], [again !== null, secs(again, "back at the bottom")], deaths(ctx));
  },
};

const goesHome = (id: string, title: string, trouble: (ctx: ScenarioCtx) => Promise<void>): Scenario => ({
  ...minerBase,
  id,
  title,
  timeoutMs: 13 * MIN,
  setup: (ctx) => minerHome(ctx),
  async run(ctx) {
    if (!(await setRole(ctx, "steve be a miner, this spot right here is your home"))) return;
    const deep = await down(ctx, 20, 6 * MIN);
    await ctx.give(ctx.bot, "raw_gold", 5); // it may have walked down an earlier run's stairs without digging anything
    await trouble(ctx);
    const back = await home(ctx, 4 * MIN);
    const stored = await until(ctx, 60_000, async () => { await ctx.sleep(1500); return ((await ctx.containerItems(ctx.scratch.chest as Vec3)).get("raw_gold") ?? 0) >= 5; });
    verdict(ctx, [deep !== null, secs(deep, "20 blocks down")], [back !== null, secs(back, "home")], [stored !== null, `chest: ${(await inChest(ctx)) || "empty"}`], deaths(ctx));
  },
});
const food = goesHome("miner.food", "Out of food while mining: comes home and empties its bag", async (ctx) => {
  await ctx.rcon(`clear ${ctx.bot} bread`);
  await ctx.rcon(`effect give ${ctx.bot} hunger 60 120`);
  await until(ctx, 60_000, async () => (await ctx.foodLevel(ctx.bot)) <= 13);
  await ctx.rcon(`effect clear ${ctx.bot}`);
});
const hurt = goesHome("miner.danger", "Badly hurt by a zombie in the tunnel: comes home alive", async (ctx) => {
  await ctx.rcon(`effect clear ${ctx.bot}`);
  await ctx.rcon(`damage ${ctx.bot} ${Math.max(1, (await ctx.health(ctx.bot)) - 9)} minecraft:generic`);
  const p = await ctx.position(ctx.bot);
  await mob(ctx, "zombie", "zed", { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
});

const coords: Scenario = {
  ...minerBase,
  id: "miner.house",
  title: "Home given by coordinates is a house: mines away from it, leaves house and yard whole, uses the chest inside",
  timeoutMs: 12 * MIN,
  async setup(ctx) {
    const c = await openLand(ctx, 24);
    const h = await buildHouse(ctx, { ...c });
    ctx.protect(h.outer, "house");
    ctx.scratch.home = { x: c.x, y: c.y, z: c.z };
    ctx.scratch.chest = { x: h.interior.max.x, y: c.y, z: h.interior.max.z };
    await ctx.setBlock(ctx.scratch.chest as Vec3, "chest");
    ctx.scratch.away = true;
    await ctx.tp(ctx.tester, await near(ctx, ctx.tester, 12, 0));
    await give(ctx, MINER_KIT);
  },
  async run(ctx) {
    const h = ctx.scratch.home as Vec3;
    if (!(await setRole(ctx, `steve be a miner, your home is at ${h.x} ${h.y} ${h.z}`))) return;
    const deep = await down(ctx, 15, 5 * MIN);
    await ctx.give(ctx.bot, "raw_gold", 5);
    await ctx.rcon(`clear ${ctx.bot} stone_pickaxe`);
    await ctx.rcon(`clear ${ctx.bot} oak_log`);
    const stored = await until(ctx, 5 * MIN, async () => { await ctx.sleep(1500); return ((await ctx.containerItems(ctx.scratch.chest as Vec3)).get("raw_gold") ?? 0) >= 5; });
    verdict(ctx, [deep !== null, secs(deep, "15 blocks down")], [stored !== null, `chest: ${(await inChest(ctx)) || "empty"}`], deaths(ctx));
  },
};

const minerScratch: Scenario = {
  ...minerBase,
  id: "miner.scratch",
  title: "From an empty bag, 20 minutes with natural mobs: own tools, down a mine, alive",
  timeoutMs: 22 * MIN,
  site: "forest",
  pillarAllowed: true,
  async setup(ctx) {
    await naturalSpawns(ctx, true);
    const g = await groundAt(ctx, 4, 0);
    ctx.scratch.home = g;
    ctx.scratch.chest = { ...g, x: g.x + 2 };
    await ctx.setBlock(ctx.scratch.chest as Vec3, "chest");
    await ctx.tp(ctx.tester, g);
  },
  async run(ctx) {
    if (!(await setRole(ctx, "steve be a miner, your home is right here"))) return;
    let deepest = 0;
    const seen = new Set<string>();
    await until(ctx, 20 * MIN, async () => {
      await ctx.sleep(10_000);
      deepest = Math.max(deepest, await depth(ctx));
      for (const i of (await ctx.inventory(ctx.bot)).keys()) if (/^(raw_|coal$|diamond$|redstone$|lapis)/.test(i)) seen.add(i);
      return false;
    });
    verdict(ctx, [chores(ctx, "mine") > 0, `${chores(ctx, "mine")} stretches of mining`], [deepest >= 25, `down to ${deepest.toFixed(0)} below the surface`], [seen.size > 0, `ores: ${[...seen].join(", ") || "none"}; chest: ${(await inChest(ctx)) || "empty"}`], deaths(ctx));
  },
};

export const farmer: Scenario[] = [plants, named, badSpot, harvest, house, forage, farmerScratch];
export const miner: Scenario[] = [noHome, trip, food, hurt, coords, minerScratch];
