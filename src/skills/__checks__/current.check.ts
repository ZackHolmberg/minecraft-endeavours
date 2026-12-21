/**
 * Live check for crossing flowing water: joins as the configured bot (stop the orchestrator first), waits to be
 * teleported onto one bank (run `tp Steve_AI <x> <y> <z>` from the server console), plans the way to the target
 * coordinates, then walks it with goTo, logging position once a second so drift with the current shows.
 * Run: npx tsx --env-file=.env src/skills/__checks__/current.check.ts <x> <y> <z>   (ROUTE_DEBUG=1 logs path events)
 */
import "../../agent/npc-agent.js"; // load order: avoids the registry's init cycle
import mineflayer from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { goTo, planRoute } from "../movement.js";

const [x, y, z] = process.argv.slice(2, 5).map(Number);
if (![x, y, z].every((n) => Number.isFinite(n))) {
  console.error("usage: current.check.ts <x> <y> <z>");
  process.exit(2);
}
const coords = { x: x!, y: y!, z: z! };

const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? "localhost",
  port: Number(process.env.MC_PORT ?? 25565),
  username: process.env.BOT_USERNAME ?? "Steve_AI",
  auth: "offline",
});
bot.loadPlugin(pathfinderPkg.pathfinder);
const t0 = Date.now();
const s = (): string => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const where = (): string => {
  const p = bot.entity?.position;
  if (!p) return "?";
  const e = bot.entity as { isInWater?: boolean; velocity: { x: number; z: number } };
  return `${p.x.toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)}${e.isInWater ? " in water" : ""}${bot.entity.onGround ? " ground" : ""} v=${e.velocity.x.toFixed(2)},${e.velocity.z.toFixed(2)}`;
};
if (process.env.ROUTE_DEBUG) {
  bot.on("path_update" as never, ((r: { status: string; path: Array<{ x: number; y: number; z: number }> }) =>
    console.log(`${s()} path_update ${r.status} len=${r.path.length} next=${r.path[0] ? `${r.path[0].x} ${r.path[0].y} ${r.path[0].z}` : "-"} at ${where()}`)) as never);
}
bot.on("path_reset" as never, ((why: string) => console.log(`${s()} path_reset ${why} at ${where()}`)) as never);

bot.once("spawn", async () => {
  console.log(`spawned at ${bot.entity.position.floored()}; waiting up to 60 s for a teleport`);
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 60_000);
    let first = true;
    bot.on("forcedMove", () => { if (first) { first = false; return; } clearTimeout(t); resolve(); });
  });
  await bot.waitForChunksToLoad();
  await new Promise((r) => setTimeout(r, 2000));
  console.log(`now at ${where()}`);
  const plan = await planRoute(bot, { target: { kind: "coords", coords } });
  console.log(`\n== planRoute (ok=${plan.ok})\n${plan.message}`);
  const tick = setInterval(() => console.log(`${s()} pos ${where()}`), 1000);
  const t = Date.now();
  const r = await goTo(bot, { target: { kind: "coords", coords } });
  clearInterval(tick);
  console.log(`\n== goTo (${Date.now() - t} ms, ok=${r.ok})\n${r.message}\nended at ${where()}`);
  bot.quit();
});
bot.on("kicked", (reason) => { console.error("kicked:", reason); process.exit(1); });
bot.on("end", () => process.exit(0));
