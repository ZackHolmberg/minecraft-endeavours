/**
 * Measures the role perks on the TEST server, without any model call: `npm run perks:check` (server up, perks installed,
 * no bot process running). A stand-in bot sets its level the way the real one does; then the server rolls every perk
 * table many times as that bot, and the average is compared with what the level promises.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import mineflayer, { type Bot } from "mineflayer";
import { loadConfig } from "../config.js";
import { APPLE_CHANCE_PER_LEVEL, BASE_HEALTH, TRIGGER, dropChance, extraHealth, triggerValue } from "../perks/numbers.js";
import { packDir } from "../perks/install.js";
import { PERK_TABLES, type PerkTable } from "../perks/tables.js";
import type { RoleName } from "../role/types.js";
import { REPO_ROOT, makeRcon, sleep, testServerEnv } from "./env.js";

const ROLLS = 2000;
/** Averages may be off by this many standard errors (some 100 comparisons are made). */
const SIGMAS = 4.5;
const AT = { x: 0, y: 180, z: 0 };

const env = testServerEnv();
process.env.MC_VERSION = env.version;
const rcon = makeRcon(env);
const run = async (c: string): Promise<string> => (await rcon.command(c)).trim();
const BOT = loadConfig(join(REPO_ROOT, "config/bots.yml")).bots[0]!.username;
const OTHER = "Tester";
let bad = 0;
const report = (ok: boolean, text: string): void => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
};

const checkPack = join(dirname(packDir(join(REPO_ROOT, "data"))), "perks-check");
function writeCheckPack(): void {
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(checkPack, path)), { recursive: true });
    writeFileSync(join(checkPack, path), text);
  };
  put("pack.mcmeta", JSON.stringify({ pack: { description: "perks check", min_format: 1, max_format: 9999 } }));
  put(
    "data/perks_check/function/roll.mcfunction",
    [
      `$execute as $(who) run loot give ${OTHER} $(src)`,
      `$execute store result score #x perks_check run clear ${OTHER} $(item)`,
      "scoreboard players operation #sum perks_check += #x perks_check",
      "scoreboard players operation #x perks_check *= #x perks_check",
      "scoreboard players operation #sq perks_check += #x perks_check",
      `clear ${OTHER}`,
      "scoreboard players remove #n perks_check 1",
      '$execute if score #n perks_check matches 1.. run function perks_check:roll {who:"$(who)",src:"$(src)",item:"$(item)"}',
      "",
    ].join("\n"),
  );
}

const score = async (who: string, name = "perks_check"): Promise<number> => Number(/has (-?\d+)/.exec(await run(`scoreboard players get ${who} ${name}`))?.[1] ?? NaN);

interface Mean { mean: number; err: number }
async function roll(who: string, src: string, item: string): Promise<Mean> {
  for (const [k, v] of [["#sum", 0], ["#sq", 0], ["#n", ROLLS]] as const) await run(`scoreboard players set ${k} perks_check ${v}`);
  await rcon.command(`function perks_check:roll {who:"${who}",src:"${src}",item:"${item}"}`, 60_000);
  if ((await score("#n")) !== 0) throw new Error(`rolling ${src} stopped early (${await score("#n")} left)`);
  const mean = (await score("#sum")) / ROLLS;
  return { mean, err: Math.sqrt(Math.max(0, (await score("#sq")) / ROLLS - mean * mean) / ROLLS) };
}

async function join1(username: string): Promise<Bot> {
  const bot = mineflayer.createBot({ host: env.host, port: env.port, username, version: env.version, auth: "offline" });
  bot.on("error", (e) => console.warn(`${username}: ${e.message}`));
  bot.on("kicked", (r) => console.warn(`${username} kicked: ${JSON.stringify(r)}`));
  await new Promise<void>((ok, no) => {
    bot.once("spawn", () => ok());
    setTimeout(() => no(new Error(`${username} could not join`)), 20_000).unref();
  });
  return bot;
}

async function setPerk(bot: Bot, role: RoleName | null, level: number): Promise<void> {
  bot.chat(`/trigger ${TRIGGER} set ${triggerValue(role, level)}`);
  await sleep(250);
}
const maxHealth = async (): Promise<number> => Number(/is ([\d.]+)/.exec(await run(`attribute ${BOT} minecraft:max_health get`))?.[1] ?? NaN);

const where = `${AT.x} ${AT.y} ${AT.z}`;
/** Puts the thing there and returns the `loot` source that breaks or kills it. */
async function prepare(t: PerkTable, age = t.ripeAge): Promise<(tool?: string) => string> {
  const name = t.path.split("/")[1]!;
  await run("kill @e[tag=perks_check]");
  await run(`setblock ${where} air`);
  if (t.path.startsWith("entities/")) {
    await run(`summon ${name} ${AT.x}.5 ${AT.y} ${AT.z}.5 {Tags:["perks_check"],NoAI:1b,NoGravity:1b,Invulnerable:1b,PersistenceRequired:1b}`);
    return () => "kill @e[tag=perks_check,limit=1]";
  }
  if (age !== undefined) await run(`setblock ${AT.x} ${AT.y - 1} ${AT.z} farmland`);
  await run(`setblock ${where} ${name}${age === undefined ? "" : `[age=${age}]`}`);
  return (tool = "netherite_pickaxe") => `mine ${where} ${tool}`;
}

const APPLE_VANILLA = 0.005;
/** Average at `level` divided by the vanilla average; apples add a fixed chance instead. */
const expected = (t: PerkTable, base: number, level: number): number => (t.perLevel ? APPLE_VANILLA + level * APPLE_CHANCE_PER_LEVEL : base * (1 + dropChance(level)));

const t0 = Date.now();
await rcon.connect();
writeCheckPack();
let bot: Bot | null = null;
let other: Bot | null = null;
try {
  await rcon.command("minecraft:reload", 60_000);
  await sleep(2500);
  other = await join1(OTHER);
  await sleep(4500); // Paper throttles logins from one address
  bot = await join1(BOT);
  await sleep(1500);
  await run("scoreboard objectives add perks_check dummy");
  for (const g of ["maxCommandChainLength", "max_command_sequence_length"]) await run(`gamerule ${g} 1000000`);
  await run(`forceload add ${AT.x} ${AT.z}`);
  await run(`gamemode creative ${OTHER}`);
  for (const p of [BOT, OTHER]) await run(`tp ${p} ${AT.x}.5 ${AT.y + 40} ${AT.z}.5`);
  await run(`gamemode creative ${BOT}`);

  for (const [role, level] of [["survivalist", 1], ["survivalist", 2], ["survivalist", 3], ["survivalist", 5], ["survivalist", 10], ["survivalist", 60], ["miner", 10], ["farmer", 10], ["survivalist", 9], [null, 0]] as const) {
    await setPerk(bot, role, level);
    const want = BASE_HEALTH + (role === "survivalist" ? extraHealth(level) : 0);
    const got = await maxHealth();
    report(got === want, `max health as ${role ?? "nothing"} ${level || ""}: ${got}, wanted ${want}`);
  }
  other.chat(`/trigger ${TRIGGER} set 110`);
  await sleep(300);
  report(!/has [1-9]/.test(await run(`scoreboard players get ${OTHER} perk_miner`)), "another player can't give themselves a perk");

  const bases = new Map<string, Mean>();
  const each = async (role: RoleName, label: string, who: string, level: number, tables: readonly PerkTable[]): Promise<void> => {
    for (const t of tables) {
      const src = (await prepare(t))();
      for (const item of t.items) {
        const key = `${t.path} ${item}`;
        const got = await roll(who, src, item);
        const base = bases.get(key);
        if (!base) {
          bases.set(key, got);
          continue;
        }
        const want = expected(t, base.mean, level);
        const err = Math.hypot(got.err, base.err * (1 + dropChance(level)), t.perLevel ? Math.sqrt(want / ROLLS) : 0);
        report(Math.abs(got.mean - want) <= SIGMAS * err, `${label} ${key}: ${got.mean.toFixed(3)} a piece, wanted ${want.toFixed(3)} (without the role ${base.mean.toFixed(3)})`);
      }
    }
    void role;
  };
  const some = (t: PerkTable): boolean => /iron_ore|wheat|cow$/.test(t.path);
  await setPerk(bot, null, 0);
  for (const r of ["miner", "farmer", "survivalist"] as const) await each(r, "", BOT, 0, PERK_TABLES.filter((t) => t.role === r));
  for (const r of ["miner", "farmer", "survivalist"] as const) {
    const mine = PERK_TABLES.filter((t) => t.role === r);
    await setPerk(bot, r, 10);
    await each(r, `${r} 10`, BOT, 10, mine);
    await each(r, `player beside a ${r} 10`, OTHER, 0, mine.filter(some));
    await each(r, `${r} 10, not its own drops`, BOT, 0, PERK_TABLES.filter((t) => t.role !== r && some(t)));
    await setPerk(bot, r, 1);
    await each(r, `${r} 1`, BOT, 1, mine.filter(some));
  }

  await setPerk(bot, "miner", 10);
  const iron = PERK_TABLES.find((t) => t.path === "blocks/iron_ore")!;
  const silk = "netherite_pickaxe[enchantments={silk_touch:1}]";
  const src = (await prepare(iron))(silk);
  const [asOre, asRaw] = [await roll(BOT, src, "iron_ore"), await roll(BOT, src, "raw_iron")];
  report(asOre.mean === 1 && asRaw.mean === 0, `silk touch: ${asOre.mean} ore and ${asRaw.mean} raw iron a piece`);
  await setPerk(bot, "farmer", 10);
  const young = await roll(BOT, (await prepare(PERK_TABLES.find((t) => t.path === "blocks/carrots")!, 3))(), "carrot");
  report(young.mean === 1, `unripe carrots: ${young.mean} a piece`);
} catch (err) {
  report(false, String(err));
} finally {
  await run("kill @e[tag=perks_check]").catch(() => undefined);
  await run(`setblock ${where} air`).catch(() => undefined);
  await run(`setblock ${AT.x} ${AT.y - 1} ${AT.z} air`).catch(() => undefined);
  await run(`forceload remove ${AT.x} ${AT.z}`).catch(() => undefined);
  await run("scoreboard objectives remove perks_check").catch(() => undefined);
  if (bot) await setPerk(bot, null, 0);
  bot?.quit();
  other?.quit();
  rmSync(checkPack, { recursive: true, force: true });
  rcon.close();
}
console.log(`\n${bad === 0 ? "all fine" : `${bad} FAILED`} (${ROLLS} rolls each, ${Math.round((Date.now() - t0) / 1000)}s)`);
process.exit(bad === 0 ? 0 : 1);
