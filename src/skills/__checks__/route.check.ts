/**
 * Live check for planRoute / goTo surface: joins as the configured bot (stop the orchestrator first), waits to be
 * teleported (run `tp Steve_AI <x> <y> <z>` into a cave from the server console), then plans the way to open sky,
 * plans the way to a player if one is given, and finally walks out with goTo surface unless --plan-only.
 * Run: npx tsx --env-file=.env src/skills/__checks__/route.check.ts [player] [--plan-only]   (ROUTE_DEBUG=1 logs path events)
 */
import "../../agent/npc-agent.js"; // load order: avoids the registry's init cycle
import mineflayer from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { goTo, planRoute } from "../movement.js";

const args = process.argv.slice(2);
const planOnly = args.includes("--plan-only");
const player = args.find((a) => !a.startsWith("--"));

const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? "localhost",
  port: Number(process.env.MC_PORT ?? 25565),
  username: process.env.BOT_USERNAME ?? "Steve_AI",
  auth: "offline",
});
bot.loadPlugin(pathfinderPkg.pathfinder);
if (process.env.ROUTE_DEBUG) {
  const t0 = Date.now();
  const s = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const where = () => { const p = bot.entity?.position; return p ? `${p.x.toFixed(1)} ${p.y.toFixed(1)} ${p.z.toFixed(1)}${(bot.entity as { isInWater?: boolean }).isInWater ? " in water" : ""}${bot.entity.onGround ? " ground" : ""}` : "?"; };
  bot.on("path_update" as never, ((r: { status: string; path: Array<{ x: number; y: number; z: number; toBreak: unknown[] }> }) =>
    console.log(`${s()} path_update ${r.status} len=${r.path.length} next=${r.path[0] ? `${r.path[0].x} ${r.path[0].y} ${r.path[0].z}${r.path[0].toBreak.length ? " DIG" : ""}` : "-"} at ${where()}`)) as never);
  bot.on("path_reset" as never, ((why: string) => console.log(`${s()} path_reset ${why} at ${where()}`)) as never);
  setInterval(() => { if (bot.entity) console.log(`${s()} pos ${where()} mining=${(bot as unknown as { pathfinder: { isMining(): boolean } }).pathfinder.isMining()}`); }, 5000).unref();
}

const timed = async (label: string, fn: () => Promise<{ ok: boolean; message: string }>): Promise<void> => {
  const t = Date.now();
  const r = await fn();
  console.log(`\n== ${label} (${Date.now() - t} ms, ok=${r.ok})\n${r.message}`);
};

bot.once("spawn", async () => {
  console.log(`spawned at ${bot.entity.position.floored()}; waiting up to 30 s for a teleport`);
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 30_000);
    let first = true;
    bot.on("forcedMove", () => { if (first) { first = false; return; } clearTimeout(t); resolve(); });
  });
  await bot.waitForChunksToLoad();
  await new Promise((r) => setTimeout(r, 2000));
  console.log(`now at ${bot.entity.position.floored()}`);
  await timed("planRoute surface", () => planRoute(bot, { target: { kind: "surface" } }));
  if (player) await timed(`planRoute to ${player}`, () => planRoute(bot, { target: { kind: "entity", entity: player } }));
  if (!planOnly) {
    await timed("goTo surface", () => goTo(bot, { target: { kind: "surface" } }));
    console.log(`ended at ${bot.entity.position.floored()}`);
  }
  bot.quit();
});
bot.on("kicked", (reason) => { console.error("kicked:", reason); process.exit(1); });
bot.on("end", () => process.exit(0));
