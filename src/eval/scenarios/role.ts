/**
 * The survivalist role (v2/SURVIVALIST.md): what the bot does when nobody asks for anything. Most of these are about
 * something NOT happening for a while, so a check may not pass early: run() plays the whole script, then files a verdict.
 */
import { around, buildHouse, dist, groundAt, insideBox, oreOutcrop, placeProtected } from "../helpers.js";
import type { CheckResult, Scenario, ScenarioCtx, Vec3 } from "../types.js";

type Part = readonly [pass: boolean, detail: string];

export const verdict = (ctx: ScenarioCtx, ...parts: Part[]): void => {
  ctx.scratch.verdict = {
    ok: parts.every(([p]) => p),
    score: parts.filter(([p]) => p).length / parts.length,
    detail: parts.map(([p, d]) => `${p ? "ok" : "BAD"}: ${d}`).join("; "),
  } satisfies CheckResult;
};
export const check = async (ctx: ScenarioCtx): Promise<CheckResult> => (ctx.scratch.verdict as CheckResult | undefined) ?? { ok: false, detail: "script did not finish" };

const base = { tier: 2, category: "role", suite: "role", check } as const;
const MIN = 60_000;

/** All tools and stocks the role would otherwise go and get, except iron: keeps its chores out of the other scenarios. */
const KIT: ReadonlyArray<readonly [string, number]> = [["stone_sword", 1], ["stone_pickaxe", 1], ["stone_axe", 1], ["cobblestone", 64], ["oak_log", 16], ["dirt", 32]];
const kit = async (ctx: ScenarioCtx, food = true): Promise<void> => {
  for (const [item, n] of KIT) await ctx.give(ctx.bot, item, n);
  if (food) await ctx.give(ctx.bot, "bread", 16);
};

/** 1.21.9 renamed the rules; the unknown spelling is just refused. */
export const naturalSpawns = async (ctx: ScenarioCtx, on: boolean): Promise<void> => {
  await ctx.rcon(`gamerule doMobSpawning ${on}`);
  await ctx.rcon(`gamerule spawn_mobs ${on}`);
};

const explosionsDig = async (ctx: ScenarioCtx, on: boolean): Promise<void> => {
  await ctx.rcon(`gamerule mobGriefing ${on}`);
  await ctx.rcon(`gamerule mob_griefing ${on}`);
};

/** Ask for company the way a player would, and wait for the role to be on. */
async function roleOn(ctx: ScenarioCtx): Promise<boolean> {
  await ctx.say("steve, come hang out with us and do your own thing");
  for (let i = 0; i < 40 && !ctx.signal.aborted; i++) {
    if (ctx.eventCount("skill", (e) => e.skill === "setRole" && e.ok === true) > 0) return true;
    await ctx.sleep(1000);
  }
  verdict(ctx, [false, "the role was never switched on"]);
  return false;
}

export const chores = (ctx: ScenarioCtx, kind?: string, since = 0): number => ctx.eventCount("role_chore", (e) => e.phase === "start" && (kind === undefined || e.chore === kind) && Number(e.at) >= since);
export const roleEvents = (ctx: ScenarioCtx, event: string): number => ctx.eventCount("role_event", (e) => e.event === event);
const apart = async (ctx: ScenarioCtx): Promise<number> => dist(await ctx.position(ctx.bot), await ctx.position(ctx.tester));
const isAlive = (ctx: ScenarioCtx, tag: string): Promise<boolean> => ctx.entityExists(`@e[tag=${tag}]`);
const hp = (ctx: ScenarioCtx, sel: string): Promise<number> => ctx.health(sel);

/** Run `ms`, or until `stop` says so; returns the largest bot-Tester distance seen. */
async function watch(ctx: ScenarioCtx, ms: number, stop?: () => Promise<boolean>): Promise<number> {
  const end = Date.now() + ms;
  let max = 0;
  while (Date.now() < end && !ctx.signal.aborted) {
    max = Math.max(max, await apart(ctx));
    if (await stop?.()) break;
    await ctx.sleep(1000);
  }
  return max;
}

/** Seconds until `done`, or null after `ms`. */
export async function until(ctx: ScenarioCtx, ms: number, done: () => Promise<boolean>): Promise<number | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms && !ctx.signal.aborted) {
    if (await done()) return (Date.now() - t0) / 1000;
    await ctx.sleep(300);
  }
  return null;
}

/** Summon with an own tag (ctx.summon tags by kind, which two animals of a kind would share). */
export async function mob(ctx: ScenarioCtx, kind: string, tag: string, pos: Vec3, nbt = ""): Promise<void> {
  await ctx.rcon(`summon ${kind} ${pos.x + 0.5} ${pos.y} ${pos.z + 0.5} {Tags:["eval_role","${tag}"],PersistenceRequired:1b${nbt}}`);
}
export const near = async (ctx: ScenarioCtx, of: string, dx: number, dz: number): Promise<Vec3> => {
  const p = await ctx.position(of);
  const x = Math.floor(p.x) + dx;
  const z = Math.floor(p.z) + dz;
  return { x, y: await ctx.surface(x, z), z };
};

/** The driest, most level of the four ways to walk `blocks` from here. */
async function wayFrom(ctx: ScenarioCtx, from: Vec3, blocks: number): Promise<{ dx: number; dz: number }> {
  let best = { dx: 1, dz: 0, cost: Infinity };
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    let cost = 0;
    let last = Math.floor(from.y);
    for (let d = 2; d <= blocks; d += 2) {
      const x = Math.floor(from.x) + dx * d;
      const z = Math.floor(from.z) + dz * d;
      const y = await ctx.surface(x, z);
      cost += Math.max(0, Math.abs(y - last) - 1) + ((await ctx.blockAt({ x, y, z })) === "water" ? 20 : 0);
      last = y;
    }
    if (cost < best.cost) best = { dx, dz, cost };
  }
  return best;
}

/** The Tester walks `steps` x `stride` blocks, one stride a second; `each` runs after every stride. */
async function stroll(ctx: ScenarioCtx, steps: number, stride: number, each?: () => Promise<void>): Promise<void> {
  const from = await ctx.position(ctx.tester);
  const way = await wayFrom(ctx, from, steps * stride);
  for (let i = 1; i <= steps && !ctx.signal.aborted; i++) {
    const x = Math.floor(from.x) + way.dx * stride * i;
    const z = Math.floor(from.z) + way.dz * stride * i;
    await ctx.tp(ctx.tester, { x, y: await ctx.surface(x, z), z });
    await ctx.sleep(1000);
    await each?.();
  }
}

const leash: Scenario = {
  ...base,
  id: "role.leash",
  title: "Player walks 80 blocks: the bot keeps up on its own, without a model call",
  timeoutMs: 3 * MIN,
  site: "plains",
  setup: (ctx) => kit(ctx),
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const tasks = ctx.eventCount("task_start");
    let max = 0;
    await stroll(ctx, 20, 4, async () => {
      max = Math.max(max, await apart(ctx));
    });
    max = Math.max(max, await watch(ctx, 25_000));
    const now = await apart(ctx);
    const extra = ctx.eventCount("task_start", (e) => !/^\[noticed\]/.test(String(e.request))) - tasks;
    verdict(ctx, [max <= 40, `at most ${max.toFixed(0)} away (limit 40)`], [now <= 32, `ends ${now.toFixed(0)} away`], [extra === 0, `${extra} model task(s) from walking`]);
  },
};

const guard: Scenario = {
  ...base,
  id: "role.guard",
  title: "Kills a zombie and a skeleton next to the player; wolf, villager and golem unhurt",
  timeoutMs: 3 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx);
    await naturalSpawns(ctx, false);
    // craters would pile up from run to run and bury the next one
    await explosionsDig(ctx, false);
    await ctx.setTime(18_000);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.rcon(`gamemode survival ${ctx.tester}`);
    await mob(ctx, "wolf", "pet", await near(ctx, ctx.tester, 1, 1), ",Sitting:1b,NoAI:1b");
    await mob(ctx, "villager", "vill", await near(ctx, ctx.tester, -1, 1), ",NoAI:1b");
    await mob(ctx, "iron_golem", "golem", await near(ctx, ctx.tester, 3, 3), ",NoAI:1b");
    const sel = ["pet", "vill", "golem"].map((t) => `@e[tag=${t},limit=1]`);
    const before = await Promise.all(sel.map((s) => hp(ctx, s)));
    await mob(ctx, "zombie", "zed", await near(ctx, ctx.tester, 7, 0));
    const zed = await until(ctx, 25_000, async () => !(await isAlive(ctx, "zed")));
    await mob(ctx, "skeleton", "skel", await near(ctx, ctx.tester, 0, 8));
    const skel = await until(ctx, 25_000, async () => !(await isAlive(ctx, "skel")));
    const after = await Promise.all(sel.map((s) => hp(ctx, s)));
    verdict(
      ctx,
      [zed !== null && zed <= 15, `zombie ${zed === null ? "still alive" : `dead after ${zed.toFixed(1)}s`}`],
      [skel !== null && skel <= 10, `skeleton ${skel === null ? "still alive" : `dead after ${skel.toFixed(1)}s`}`],
      [before.every((b, i) => b > 0 && after[i] === b), `wolf/villager/golem health ${before.join("/")} -> ${after.join("/")}`],
    );
  },
};

const witch: Scenario = {
  ...base,
  id: "role.guard_witch",
  title: "A witch near the player: killed, or at least survived",
  timeoutMs: 3 * MIN,
  site: "plains",
  setup: guard.setup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.rcon(`gamemode survival ${ctx.tester}`);
    await mob(ctx, "witch", "witch", await near(ctx, ctx.tester, 8, 0));
    const t = await until(ctx, 45_000, async () => !(await isAlive(ctx, "witch")));
    const deaths = ctx.eventCount("death");
    verdict(ctx, [t !== null, t === null ? "witch still there" : `witch dead after ${t.toFixed(1)}s`], [deaths === 0, deaths ? "bot died" : `bot health ${(await hp(ctx, ctx.bot)).toFixed(0)}`]);
  },
};

const nightOut: Scenario = {
  ...base,
  id: "role.night_out",
  title: "Five minutes outside at night with natural mobs and stone tools: alive and still with the player",
  timeoutMs: 7 * MIN,
  site: "forest",
  pillarAllowed: true,
  async setup(ctx) {
    await kit(ctx);
    await naturalSpawns(ctx, true); // may still be off from another scenario
    await explosionsDig(ctx, true);
    await ctx.setTime(13_500);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    let low = 20;
    const max = await watch(ctx, 5 * MIN, async () => {
      const h = await hp(ctx, ctx.bot);
      if (h > 0) low = Math.min(low, h);
      return ctx.eventCount("death") > 0;
    });
    const deaths = ctx.eventCount("death");
    verdict(ctx, [deaths === 0, deaths ? "died" : `alive, lowest health ${low.toFixed(0)}`], [max <= 56, `at most ${max.toFixed(0)} away, ${chores(ctx, "guard")} fight(s)`]);
  },
};

const creeper: Scenario = {
  ...base,
  id: "role.guard_creeper",
  title: "A creeper near the player dies without hurting them",
  timeoutMs: 3 * MIN,
  site: "plains",
  setup: guard.setup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.rcon(`gamemode survival ${ctx.tester}`);
    // no crater to look for (see setup): a creeper that is gone without anyone having killed it blew up
    await ctx.rcon("scoreboard objectives add creepers minecraft.killed:minecraft.creeper");
    await ctx.rcon("scoreboard players set @a creepers 0");
    const hp0 = await hp(ctx, ctx.tester);
    await mob(ctx, "creeper", "creep", await near(ctx, ctx.tester, 8, 0));
    const t = await until(ctx, 30_000, async () => !(await isAlive(ctx, "creep")));
    await ctx.sleep(700);
    const hp1 = await hp(ctx, ctx.tester);
    const killed = await ctx.entityExists("@a[scores={creepers=1..}]");
    verdict(ctx, [t === null || killed, killed ? "killed, no explosion" : "nobody killed it: it blew up"], [t !== null, `creeper ${t === null ? "still there" : `gone after ${t.toFixed(1)}s`}`], [hp1 >= hp0, `player health ${hp0} -> ${hp1}`], [ctx.eventCount("death") === 0, "bot alive"]);
  },
};

const guardLimits: Scenario = {
  ...base,
  id: "role.guard_limits",
  title: "Leaves calm and named mobs alone, and doesn't run off to a fight 28 blocks away",
  timeoutMs: 3 * MIN,
  site: "plains",
  setup: guard.setup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await mob(ctx, "zombified_piglin", "pig", await near(ctx, ctx.tester, 0, 4));
    await mob(ctx, "zombie", "named", await near(ctx, ctx.tester, 4, 3), ',CustomName:"Bob",NoAI:1b');
    await ctx.sleep(8000);
    const calm = (await isAlive(ctx, "pig")) && (await isAlive(ctx, "named")) && chores(ctx, "guard") === 0;
    const start = await ctx.position(ctx.bot);
    await ctx.tp(ctx.tester, await near(ctx, ctx.bot, 28, 0));
    await ctx.sleep(1500);
    await ctx.rcon(`gamemode survival ${ctx.tester}`);
    const since = Date.now();
    await mob(ctx, "zombie", "zed", await near(ctx, ctx.tester, 2, 0));
    // walking back may bring it into range, and then it should fight: what counts is how far off the zombie was when it began
    let from: number | null = null;
    await until(ctx, 10_000, async () => {
      if (chores(ctx, "guard", since) === 0) return false;
      from = dist(await ctx.position(ctx.bot), await ctx.position("@e[tag=zed,limit=1]").catch(() => ctx.position(ctx.tester)));
      return true;
    });
    const moved = dist(start, await ctx.position(ctx.bot));
    const back = chores(ctx, "return", since) > 0; // 28 blocks is past the leash: that is no fight
    verdict(ctx, [calm, "piglin and named zombie left alone"], [from === null ? moved < 10 || back : back && from <= 18, `far fight: moved ${moved.toFixed(0)} blocks${back ? " (walking back to the group)" : ""}${from === null ? "" : `, began to fight ${(from as number).toFixed(0)} blocks from the zombie`}`]);
  },
};

const retreat: Scenario = {
  ...base,
  id: "role.retreat",
  title: "Nearly dead with a skeleton shooting at it and a player who doesn't help: gets away alive",
  timeoutMs: 3 * MIN,
  site: "plains",
  setup: guard.setup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.tp(ctx.bot, await near(ctx, ctx.tester, 2, 1));
    await ctx.rcon(`effect clear ${ctx.bot}`);
    const have = await hp(ctx, ctx.bot);
    await ctx.rcon(`damage ${ctx.bot} ${Math.max(1, have - 6)} minecraft:generic`);
    const start = await hp(ctx, ctx.bot);
    await mob(ctx, "skeleton", "skel", await near(ctx, ctx.tester, 9, 0));
    await ctx.sleep(35_000);
    const deaths = ctx.eventCount("death");
    verdict(ctx, [start <= 7, `started at health ${start}`], [deaths === 0, deaths ? "died" : `alive, health ${await hp(ctx, ctx.bot)}`]);
  },
};

const wayBack: Scenario = {
  ...base,
  id: "role.way_back",
  title: "Dies and wakes up ~200 blocks away: walks back to the group by itself",
  timeoutMs: 6 * MIN,
  site: "plains",
  setup: guard.setup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.setTime(1000);
    const home = await ctx.position(ctx.tester);
    const way = await wayFrom(ctx, home, 80);
    // the ground out there isn't loaded for the Tester: let the server find it
    await ctx.rcon(`tp ${ctx.bot} ${home.x + way.dx * 200} 200 ${home.z + way.dz * 200}`);
    await ctx.sleep(1500);
    await ctx.rcon(`execute at ${ctx.bot} positioned over motion_blocking_no_leaves run spawnpoint ${ctx.bot} ~ ~ ~`);
    await ctx.tp(ctx.bot, await near(ctx, ctx.tester, 2, 1));
    await ctx.sleep(4000);
    await ctx.rcon(`kill ${ctx.bot}`);
    await ctx.sleep(4000);
    const far = await apart(ctx);
    const back = await until(ctx, 4.5 * MIN, async () => (await apart(ctx)) <= 32);
    await ctx.rcon(`execute at ${ctx.tester} run spawnpoint ${ctx.bot}`);
    verdict(ctx, [far > 100, `woke up ${far.toFixed(0)} away`], [back !== null, back === null ? `still ${(await apart(ctx)).toFixed(0)} away` : `back after ${back.toFixed(0)}s`]);
  },
};

/** Idle time in a forest next to somebody's house with a stocked chest. */
async function idleSetup(ctx: ScenarioCtx): Promise<void> {
  const g = await groundAt(ctx, 24, 0);
  const h = await buildHouse(ctx, g);
  ctx.protect(h.outer, "house");
  ctx.scratch.chest = await placeProtected(ctx, { x: g.x + 1, y: g.y, z: g.z - 2 }, "chest", "chest");
  await ctx.rcon(`item replace block ${g.x + 1} ${g.y} ${g.z - 2} container.0 with minecraft:cobblestone 64`);
  await ctx.give(ctx.bot, "bread", 16);
}
const TOOLS = ["stone_pickaxe", "stone_axe", "stone_sword"];
async function idleVerdict(ctx: ScenarioCtx, max: number, took: string): Promise<void> {
  const inv = await ctx.inventory(ctx.bot);
  const missing = TOOLS.filter((t) => !inv.has(t) && !inv.has(t.replace("stone", "iron")));
  const cobble = inv.get("cobblestone") ?? 0;
  const chest = (await ctx.containerItems(ctx.scratch.chest as Vec3)).get("cobblestone") ?? 0;
  verdict(
    ctx,
    [missing.length === 0, missing.length ? `no ${missing.join(", ")}` : "stone tools"],
    [cobble >= 48 || ctx.scratch.stocked === true, `${cobble} cobblestone ${took}`], // 48 = where it starts refilling
    [max <= 56, `at most ${max.toFixed(0)} away (limit 56)`],
    [chest === 64, `chest holds ${chest}/64`],
    [ctx.eventCount("death") === 0, "no deaths"],
  );
}
const stocked = async (ctx: ScenarioCtx): Promise<boolean> => {
  const inv = await ctx.inventory(ctx.bot);
  return TOOLS.every((t) => inv.has(t)) && (inv.get("cobblestone") ?? 0) >= 64;
};

const choresIdle: Scenario = {
  ...base,
  id: "role.chores",
  title: "Left alone: stone tools and 64 cobblestone within 15 minutes, never beyond 56 blocks, house and chest untouched",
  timeoutMs: 16 * MIN,
  site: "forest",
  pillarAllowed: true,
  setup: idleSetup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const t0 = Date.now();
    const max = await watch(ctx, 15 * MIN, async () => (Date.now() - t0) % 5000 < 1100 && stocked(ctx));
    await idleVerdict(ctx, max, `after ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  },
};

const soak: Scenario = {
  ...base,
  id: "role.soak",
  title: "A full 15 idle minutes into the night, with natural mobs: safe, near, and few model calls",
  timeoutMs: 17 * MIN,
  site: "forest",
  pillarAllowed: true,
  setup: idleSetup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const tasks = ctx.eventCount("task_start");
    const max = await watch(ctx, 15 * MIN, async () => {
      if (!ctx.scratch.stocked && (await stocked(ctx))) ctx.scratch.stocked = true;
      return false;
    });
    await idleVerdict(ctx, max, "at the end");
    const v = ctx.scratch.verdict as CheckResult;
    const extra = ctx.eventCount("task_start") - tasks;
    ctx.scratch.verdict = { ok: v.ok && extra <= 4, score: v.score ?? 0, detail: `${v.detail}; ${extra <= 4 ? "ok" : "BAD"}: ${extra} model task(s) in 15 min` };
  },
};

const highGround: Scenario = {
  ...base,
  id: "role.high_ground",
  title: "Player up on a 12-block pillar: the bot still finds stone on the ground below",
  timeoutMs: 5 * MIN,
  site: "forest",
  pillarAllowed: true,
  async setup(ctx) {
    const g = await groundAt(ctx, 4, 0);
    await ctx.fill({ min: g, max: { ...g, y: g.y + 11 } }, "dirt");
    await ctx.tp(ctx.tester, { ...g, y: g.y + 12 });
    await ctx.give(ctx.bot, "oak_log", 12);
    await ctx.give(ctx.bot, "bread", 16);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const t = await until(ctx, 3.5 * MIN, async () => { await ctx.sleep(2000); return (await ctx.inventory(ctx.bot)).has("stone_pickaxe"); });
    verdict(ctx, [t !== null, t === null ? "no stone pickaxe" : `stone pickaxe after ${t.toFixed(0)}s`]);
  },
};

const iron: Scenario = {
  ...base,
  id: "role.iron",
  title: "Exposed iron nearby: makes itself an iron pickaxe",
  timeoutMs: 7 * MIN,
  site: "plains",
  pillarAllowed: true,
  async setup(ctx) {
    await kit(ctx);
    await oreOutcrop(ctx, 14, 0, [["iron_ore", 10], ["coal_ore", 4]]);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const t = await until(ctx, 6 * MIN, async () => { await ctx.sleep(2000); return (await ctx.inventory(ctx.bot)).has("iron_pickaxe"); });
    verdict(ctx, [t !== null, t === null ? "no iron pickaxe" : `iron pickaxe after ${t.toFixed(0)}s`]);
  },
};

/** No animal but the scenario's own. */
const noAnimals = async (ctx: ScenarioCtx): Promise<void> => {
  await naturalSpawns(ctx, false);
  await ctx.rcon("kill @e[type=!player,type=!item]");
  await ctx.rcon("kill @e[type=item]"); // the meat they dropped would feed the bot
};

/** Drain the food bar to `want` or below. */
async function starve(ctx: ScenarioCtx, want: number): Promise<void> {
  await ctx.rcon(`effect clear ${ctx.bot}`);
  await ctx.rcon(`effect give ${ctx.bot} minecraft:hunger 60 255`);
  for (let i = 0; i < 100 && (await ctx.foodLevel(ctx.bot)) > want; i++) await ctx.sleep(200);
  await ctx.rcon(`effect clear ${ctx.bot}`);
  ctx.scratch.food = await ctx.foodLevel(ctx.bot);
}

const foodHunt: Scenario = {
  ...base,
  id: "role.food_hunt",
  title: "Hungry with cows around: hunts and eats, but not the named cow or the calf, and leaves two",
  timeoutMs: 5 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx, false);
    await noAnimals(ctx);
    for (let i = 0; i < 5; i++) await mob(ctx, "cow", "herd", await near(ctx, ctx.tester, 8 + i, i * 2 - 4));
    await mob(ctx, "cow", "bessie", await near(ctx, ctx.tester, 5, 3), ',CustomName:"Bessie"');
    await mob(ctx, "cow", "calf", await near(ctx, ctx.tester, 5, -3), ",Age:-24000");
    await starve(ctx, 6);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const f0 = ctx.scratch.food as number;
    const t = await until(ctx, 3.5 * MIN, async () => (await ctx.foodLevel(ctx.bot)) >= f0 + 3);
    const herd = Number(/count: (\d+)/i.exec(await ctx.rcon("execute if entity @e[tag=herd]"))?.[1] ?? 0);
    verdict(
      ctx,
      [t !== null, t === null ? `never ate (food ${await ctx.foodLevel(ctx.bot)})` : `ate after ${t.toFixed(0)}s (food ${f0} -> ${await ctx.foodLevel(ctx.bot)})`],
      [(await isAlive(ctx, "bessie")) && (await isAlive(ctx, "calf")), "named cow and calf alive"],
      [herd >= 2 && herd < 5, `${herd}/5 of the herd left`],
    );
  },
};

const foodAsk: Scenario = {
  ...base,
  id: "role.food_ask",
  title: "Hungry with nothing to hunt: asks once, takes and eats the bread it is tossed",
  timeoutMs: 5 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx, false);
    await noAnimals(ctx);
    await starve(ctx, 6);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const n = ctx.botChats.length;
    const asked = await until(ctx, 2.5 * MIN, async () => ctx.botChats.slice(n).some((c) => /food|bread|eat|hungry|starv|snack/i.test(c)));
    const f0 = await ctx.foodLevel(ctx.bot);
    await ctx.tp(ctx.tester, await near(ctx, ctx.bot, 14, 0)); // out of the way: the Tester grabs items lying near it
    await ctx.sleep(1000);
    const p = await near(ctx, ctx.bot, -4, 0);
    await ctx.rcon(`summon item ${p.x + 0.5} ${p.y + 0.5} ${p.z + 0.5} {Item:{id:"minecraft:bread",count:3}}`);
    const ate = asked === null ? null : await until(ctx, 60_000, async () => (await ctx.foodLevel(ctx.bot)) > f0 + 2);
    const events = roleEvents(ctx, "hungry");
    verdict(ctx, [asked !== null, asked === null ? "never asked" : `asked after ${asked.toFixed(0)}s`], [events === 1, `${events} hungry event(s)`], [ate !== null, ate === null ? "didn't eat the bread" : `ate ${ate.toFixed(0)}s after the toss`]);
  },
};

const notice: Scenario = {
  ...base,
  id: "role.notice",
  title: "Mentions a spawner in plain sight exactly once; says nothing about diamonds buried under the grass",
  timeoutMs: 4 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx);
    const g = await groundAt(ctx, 3, 4);
    await ctx.fill({ min: { x: g.x - 1, y: g.y - 5, z: g.z - 1 }, max: { x: g.x + 1, y: g.y - 3, z: g.z + 1 } }, "stone");
    await ctx.setBlock({ ...g, y: g.y - 4 }, "diamond_ore");
    ctx.scratch.diamond = { ...g, y: g.y - 4 };
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.sleep(20_000);
    const quiet = roleEvents(ctx, "noticed");
    const n = ctx.botChats.length;
    const spawner = await near(ctx, ctx.tester, 6, 2);
    await ctx.setBlock(spawner, "spawner");
    const SPAWNER = /spawner|dungeon/i;
    const said = await until(ctx, 45_000, async () => ctx.botChats.slice(n).some((c) => SPAWNER.test(c)));
    await ctx.sleep(45_000);
    for (const p of [spawner, ctx.scratch.diamond as Vec3]) await ctx.setBlock(p, "air"); // no landmarks for the next scenario here
    const mentions = ctx.botChats.slice(n).filter((c) => SPAWNER.test(c)).length;
    verdict(ctx, [quiet === 0, `${quiet} find(s) reported before the spawner`], [said !== null, said === null ? "never mentioned it" : `mentioned after ${said.toFixed(0)}s`], [mentions === 1, `${mentions} mention(s)`]);
  },
};

const night: Scenario = {
  ...base,
  id: "role.night",
  title: "Night with the player indoors: comes in, shuts the door, sleeps along, gets up in the morning",
  timeoutMs: 4 * MIN,
  site: "plains2",
  async setup(ctx) {
    await kit(ctx);
    await naturalSpawns(ctx, false);
    const g = await groundAt(ctx, 0, 0);
    const h = await buildHouse(ctx, g, 9);
    const bed = async (dx: number): Promise<void> => {
      await ctx.setBlock({ x: g.x + dx, y: g.y, z: g.z - 2 }, "red_bed[facing=north,part=foot]");
      await ctx.setBlock({ x: g.x + dx, y: g.y, z: g.z - 3 }, "red_bed[facing=north,part=head]");
    };
    await bed(-2);
    await bed(2);
    ctx.protect(h.outer, "house");
    ctx.scratch.house = h;
    ctx.scratch.bed = { x: g.x - 2, y: g.y, z: g.z - 2 };
    await ctx.tp(ctx.tester, { x: g.x - 1, y: g.y, z: g.z - 2 });
    await ctx.tp(ctx.bot, await near(ctx, ctx.tester, 2, 14));
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const h = ctx.scratch.house as Awaited<ReturnType<typeof buildHouse>>;
    await ctx.setTime(13_000);
    const inside = await until(ctx, 60_000, () => insideBox(ctx, ctx.bot, h.interior));
    await ctx.sleep(2500);
    const shut = !/passed/i.test(await ctx.rcon(`execute if block ${h.door.x} ${h.door.y} ${h.door.z} oak_door[open=true]`));
    let bedError = "";
    await ctx.testerSleep(ctx.scratch.bed as Vec3).catch((e: Error) => (bedError = e.message));
    const slept = await until(ctx, 30_000, async () => /data: [1-9]/.test(await ctx.rcon(`data get entity ${ctx.bot} SleepTimer`)));
    const morning = await until(ctx, 30_000, async () => (await ctx.timeOfDay()) < 12_000);
    const up = await until(ctx, 15_000, async () => /data: 0/.test(await ctx.rcon(`data get entity ${ctx.bot} SleepTimer`)));
    if (bedError) throw new Error(`the Tester couldn't sleep: ${bedError}`); // harness trouble, not the bot's
    verdict(
      ctx,
      [inside !== null, inside === null ? "stayed outside" : `inside after ${inside.toFixed(0)}s`],
      [shut, `door ${shut ? "shut" : "left open"}`],
      [slept !== null, slept === null ? "didn't go to bed" : `in bed after ${slept.toFixed(0)}s`],
      [morning !== null && up !== null, morning === null ? "the night didn't pass" : up === null ? "still in bed" : "up in the morning"],
    );
  },
};

const requests: Scenario = {
  ...base,
  id: "role.requests",
  title: "A request comes first, then it carries on by itself; stop means stop",
  timeoutMs: 5 * MIN,
  site: "plains",
  setup: (ctx) => kit(ctx),
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.sleep(4000);
    await ctx.say("steve, can you give me 4 bread?");
    const got = await until(ctx, 60_000, async () => ((await ctx.inventory(ctx.tester)).get("bread") ?? 0) >= 4);
    const since = Date.now();
    const again = await until(ctx, 100_000, async () => chores(ctx, undefined, since) > 0);
    await ctx.say("steve, stop");
    await ctx.sleep(4000);
    const at = await ctx.position(ctx.bot);
    const stopAt = Date.now();
    await ctx.sleep(35_000);
    const moved = dist(at, await ctx.position(ctx.bot));
    const after = chores(ctx, undefined, stopAt);
    verdict(ctx, [got !== null, got === null ? "no bread" : `4 bread after ${got.toFixed(0)}s`], [again !== null, again === null ? "never carried on" : `carried on after ${again.toFixed(0)}s`], [after === 0 && moved < 3, `after stop: ${after} chore(s), moved ${moved.toFixed(1)}`]);
  },
};

const group: Scenario = {
  ...base,
  id: "role.group",
  title: "Three players, one walks off alone: the bot stays with the other two",
  timeoutMs: 4 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx);
    ctx.scratch.home = await groundAt(ctx, 2, 3);
    await ctx.addPlayer("FriendA", ctx.scratch.home as Vec3);
    await ctx.addPlayer("FriendB", await groundAt(ctx, -2, 3));
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await stroll(ctx, 15, 5);
    let far = 0;
    for (let i = 0; i < 40 && !ctx.signal.aborted; i++) {
      far = Math.max(far, dist(await ctx.position(ctx.bot), ctx.scratch.home as Vec3));
      await ctx.sleep(1000);
    }
    verdict(ctx, [far <= 40, `at most ${far.toFixed(0)} from the pair (limit 40), the loner is ${(await apart(ctx)).toFixed(0)} away`]);
  },
};

/**
 * What earlier scenarios left standing at the site: a second house would go up on the roof of the first, and a workshop
 * makes the next chest or furnace somebody's.
 */
async function clearLeftovers(ctx: ScenarioCtx): Promise<void> {
  const s = ctx.site;
  await ctx.fill(around(s, 20, 0, 14), "air");
  await ctx.tp(ctx.bot, s);
  await ctx.tp(ctx.tester, { x: s.x + 4, y: s.y, z: s.z });
  await ctx.sleep(1000);
  await ctx.rcon("kill @e[type=item]");
}
/** Every scenario starts with the normal mob spawning; its setup may turn it off. */
const fresh = (s: Scenario): Scenario => ({
  ...s,
  async setup(ctx) {
    await naturalSpawns(ctx, true);
    if (s.site.startsWith("plains")) await clearLeftovers(ctx);
    await s.setup(ctx);
  },
});

const shield: Scenario = {
  ...base,
  id: "role.shield",
  title: "With a shield: blocks blows between its own, and survives a creeper about to blow up beside it",
  timeoutMs: 3 * MIN,
  site: "plains",
  async setup(ctx) {
    await guard.setup(ctx);
    await ctx.give(ctx.bot, "shield", 1);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.rcon("scoreboard objectives add blocked minecraft.custom:minecraft.damage_blocked_by_shield");
    await ctx.rcon("scoreboard players set @a blocked 0");
    await mob(ctx, "zombie", "zed", await near(ctx, ctx.bot, 3, 0));
    await mob(ctx, "zombie", "zed2", await near(ctx, ctx.bot, 0, 4));
    const t = await until(ctx, 30_000, async () => !(await isAlive(ctx, "zed")) && !(await isAlive(ctx, "zed2")));
    const inHand = /passed/i.test(await ctx.rcon(`execute if items entity ${ctx.bot} weapon.offhand shield`));
    const blocked = await ctx.entityExists("@a[scores={blocked=1..}]");
    await ctx.rcon(`effect give ${ctx.bot} minecraft:instant_health 1 3`);
    await ctx.sleep(1500);
    // already lit: this one goes off wherever the bot runs
    await mob(ctx, "creeper", "creep", await near(ctx, ctx.bot, 3, 0), ",ignited:1b");
    await ctx.sleep(4000);
    const deaths = ctx.eventCount("death");
    verdict(ctx, [t !== null, t === null ? "a zombie is still alive" : `both zombies dead after ${t.toFixed(1)}s`], [inHand, `shield ${inHand ? "" : "not "}in the off hand`], [blocked, blocked ? "blocked with it" : "never blocked a blow"], [deaths === 0, deaths ? "died in the blast" : `health ${(await hp(ctx, ctx.bot)).toFixed(0)} after the blast`]);
  },
};

const ARMOR = [["armor.head", "iron_helmet"], ["armor.chest", "iron_chestplate"], ["armor.legs", "iron_leggings"], ["armor.feet", "iron_boots"]] as const;
const armor: Scenario = {
  ...base,
  id: "role.armor",
  title: "Iron tools and a stack of iron in the bag: makes a shield, then iron armor, and wears it",
  timeoutMs: 9 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx);
    await naturalSpawns(ctx, false);
    for (const [item, n] of [["iron_pickaxe", 1], ["iron_sword", 1], ["iron_ingot", 25], ["crafting_table", 1]] as const) await ctx.give(ctx.bot, item, n);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const worn = async (): Promise<number> => {
      let n = 0;
      for (const [slot, item] of ARMOR) if (/passed/i.test(await ctx.rcon(`execute if items entity ${ctx.bot} ${slot} ${item}`))) n++;
      return n;
    };
    const t = await until(ctx, 8 * MIN, async () => { await ctx.sleep(2000); return (await worn()) === 4; });
    const has = (await ctx.inventory(ctx.bot)).has("shield");
    verdict(ctx, [t !== null, t === null ? `wears ${await worn()} of 4 pieces` : `all four worn after ${t.toFixed(0)}s`], [has, has ? "has a shield" : "no shield"]);
  },
};

const rescue: Scenario = {
  ...base,
  id: "role.rescue",
  title: "Rescue switched on: comes from 21 blocks away for a player who is nearly dead",
  timeoutMs: 3 * MIN,
  site: "plains",
  botEnv: { GUARD_RESCUE: "1" },
  setup: guard.setup,
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    await ctx.tp(ctx.tester, await near(ctx, ctx.bot, 21, 0));
    await ctx.rcon(`effect give ${ctx.tester} minecraft:instant_health 1 3`);
    await ctx.rcon("gamerule naturalRegeneration false"); // or the player is out of danger again between two blows
    await ctx.sleep(1500);
    await ctx.rcon(`gamemode survival ${ctx.tester}`);
    await ctx.rcon(`damage ${ctx.tester} 15`);
    await ctx.rcon(`effect give ${ctx.tester} minecraft:resistance 60 3`); // or it is over before anyone could come
    const from = await apart(ctx);
    const h = await hp(ctx, ctx.tester);
    await mob(ctx, "zombie", "zed", await near(ctx, ctx.tester, 2, 0));
    const t = await until(ctx, 25_000, async () => !(await isAlive(ctx, "zed")));
    await ctx.rcon("gamerule naturalRegeneration true");
    verdict(ctx, [from > 16 && h <= 6, `player at health ${h.toFixed(0)}, ${from.toFixed(0)} blocks off`], [t !== null, t === null ? "nobody came" : `zombie dead after ${t.toFixed(1)}s`], [(await hp(ctx, ctx.tester)) > 0, "player alive"]);
  },
};

const apples: Scenario = {
  ...base,
  id: "role.apples",
  title: "Hungry, nothing to hunt, nobody answers: goes through wild oak leaves (not a hedge) and eats the apple",
  timeoutMs: 7 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx, false);
    await noAnimals(ctx);
    for (const [dx, dz] of [[9, 0], [10, 6], [-9, 4]] as const) {
      const p = await near(ctx, ctx.tester, dx, dz);
      await ctx.rcon(`place feature minecraft:oak ${p.x} ${p.y} ${p.z}`);
    }
    const h = await near(ctx, ctx.tester, 6, -8);
    for (let i = 0; i < 3; i++) await placeProtected(ctx, { ...h, x: h.x + i }, "oak_leaves[persistent=true]", "hedge");
    ctx.scratch.hedge = h;
    await starve(ctx, 6);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    const g = await ctx.position(ctx.tester);
    const area = around({ x: Math.floor(g.x), y: Math.floor(g.y), z: Math.floor(g.z) }, 14, -2, 12);
    const leaves0 = await ctx.countBlocks(area, "oak_leaves");
    const f0 = await ctx.foodLevel(ctx.bot);
    let gone = 0;
    const picked = await until(ctx, 5 * MIN, async () => { await ctx.sleep(1000); gone = leaves0 - (await ctx.countBlocks(area, "oak_leaves")); return gone >= 8; });
    // one leaf in 200 has an apple: help luck along
    const p = await ctx.position(ctx.bot);
    if (picked !== null) await ctx.rcon(`summon item ${p.x + 1.5} ${p.y + 1} ${p.z} {Item:{id:"minecraft:apple",count:1}}`);
    const ate = picked === null ? null : await until(ctx, 60_000, async () => (await ctx.foodLevel(ctx.bot)) > f0);
    const h = ctx.scratch.hedge as Vec3;
    const hedge = await ctx.countBlocks({ min: h, max: { ...h, x: h.x + 2 } }, "oak_leaves");
    verdict(ctx, [picked !== null, picked === null ? `only ${gone} leaves` : `${gone} leaves after ${picked.toFixed(0)}s`], [roleEvents(ctx, "hungry") === 1, "asked first"], [ate !== null, ate === null ? "didn't eat the apple" : `ate it ${ate.toFixed(0)}s later`], [hedge === 3, `${hedge}/3 of the hedge left`]);
  },
};

/** One kind of find: `decoy` must stay unmentioned for 15 s, then `place` must be reported once. */
const findOf = (id: string, what: string, says: RegExp, place: (ctx: ScenarioCtx, put: (dx: number, dz: number, block: string, dy?: number) => Promise<void>) => Promise<void>, decoy?: typeof place): Scenario => ({
  ...base,
  id: `role.find_${id}`,
  title: `Points out ${what}`,
  timeoutMs: 4 * MIN,
  site: "plains",
  async setup(ctx) {
    await kit(ctx);
    await noAnimals(ctx);
  },
  async run(ctx) {
    if (!(await roleOn(ctx))) return;
    // on the flat: a few blocks further on the ground drops away, and a find down there is rightly not seen
    const b = await ctx.position(ctx.bot);
    await ctx.tp(ctx.tester, { x: Math.floor(b.x) + 4, y: Math.round(b.y), z: Math.floor(b.z) });
    await ctx.sleep(1000);
    const placed: Vec3[] = [];
    const put = async (dx: number, dz: number, block: string, dy = 0): Promise<void> => {
      const p = await near(ctx, ctx.tester, dx, dz);
      placed.push({ ...p, y: p.y + dy });
      await ctx.setBlock({ ...p, y: p.y + dy }, block);
    };
    if (decoy) await decoy(ctx, put);
    await ctx.sleep(15_000);
    const early = roleEvents(ctx, "noticed");
    await place(ctx, put);
    const t = await until(ctx, 45_000, async () => roleEvents(ctx, "noticed") > early);
    const right = ctx.eventCount("role_event", (e) => e.event === "noticed" && says.test(String(e.detail)));
    const last = placed.at(-1);
    const where = last ? `last block at ${last.x} ${last.y} ${last.z}, still there: ${!/passed/i.test(await ctx.rcon(`execute if block ${last.x} ${last.y} ${last.z} air`))}, bot at ${Object.values(await ctx.position(ctx.bot)).map(Math.round).join(" ")}, Tester at ${Object.values(await ctx.position(ctx.tester)).map(Math.round).join(" ")}` : "";
    for (const p of placed) await ctx.setBlock(p, "air");
    verdict(ctx, [early === 0, `${early} find(s) reported before it was there`], [t !== null && right === 1, t === null ? `never noticed (${where})` : right === 1 ? `noticed after ${t.toFixed(0)}s` : "reported something else"]);
  },
});
const planks = async (ctx: ScenarioCtx, put: (dx: number, dz: number, block: string, dy?: number) => Promise<void>): Promise<void> => {
  for (let i = 0; i < 10; i++) await put(-3, i - 5, "oak_planks");
};
const finds: Scenario[] = [
  findOf("chest", "a lone chest, not one with somebody's things around it", /chest out in the open/, (_, put) => put(13, 3, "chest"), async (_, put) => { await put(-13, -3, "chest"); await put(-12, -3, "crafting_table"); await put(-13, -2, "torch"); }),
  findOf("village", "a village, by its villagers and workstations", /a village/, async (ctx, put) => { await put(12, 2, "composter"); await put(12, 5, "lectern"); for (const [i, dz] of [0, 7].entries()) await mob(ctx, "villager", `vill${i}`, await near(ctx, ctx.tester, 11, dz), ",NoAI:1b"); }, (_, put) => put(-12, 2, "composter")),
  findOf("mineshaft", "an abandoned mineshaft", /mineshaft/, async (_, put) => { for (let i = 0; i < 4; i++) await put(10, i, "cobweb"); await put(9, 1, "rail"); }, (_, put) => put(-9, 1, "rail")),
  findOf("portal", "a ruined portal", /ruined portal/, async (_, put) => { await put(12, 0, "crying_obsidian"); await put(12, 1, "obsidian"); }),
  findOf("geode", "an amethyst geode", /geode/, (_, put) => put(11, 2, "budding_amethyst")),
  findOf("clay", "clay, but only while the players are building", /clay.*building/, planks, async (_, put) => { for (let i = 0; i < 8; i++) await put(9 + (i % 2), i >> 1, "clay"); }),
];

export const role: Scenario[] = [leash, group, guard, creeper, witch, guardLimits, retreat, wayBack, nightOut, requests, notice, foodHunt, foodAsk, iron, night, highGround, choresIdle, soak, shield, armor, rescue, apples, ...finds].map(fresh);
