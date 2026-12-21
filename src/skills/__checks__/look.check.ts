/**
 * Live check for look.ts: joins the server as the configured bot (stop the orchestrator first: same username),
 * prints what `inspect` reports for the build a player is at and for the terrain around the bot and toward the
 * player, with timings, then leaves.
 *
 * Run: npx tsx --env-file=.env src/skills/__checks__/look.check.ts <player>
 */
import mineflayer from "mineflayer";
import { loadConfig } from "../../config.js";
import { inspect } from "../look.js";

const player = process.argv[2];
if (!player) {
  console.error("usage: look.check.ts <player>");
  process.exit(2);
}
const config = loadConfig();
const bot = mineflayer.createBot({ host: config.mcHost, port: config.mcPort, username: config.bots[0]!.username, version: config.mcVersion, auth: "offline" });
bot.once("kicked", (reason) => {
  console.error("kicked:", reason);
  process.exit(1);
});
bot.once("error", (err) => {
  console.error("error:", err.message);
  process.exit(1);
});
bot.once("spawn", async () => {
  await bot.waitForChunksToLoad();
  await new Promise((r) => setTimeout(r, 2_000)); // let the player entity arrive
  const runs: Array<[string, Parameters<typeof inspect>[1]]> = [
    [`build near ${player}`, { what: "build", near: player }],
    ["terrain around the bot", { what: "terrain" }],
    [`terrain toward ${player}`, { what: "terrain", toward: player }],
  ];
  for (const [label, params] of runs) {
    const t0 = performance.now();
    const r = await inspect(bot, params);
    console.log(`\n== ${label} (${Math.round(performance.now() - t0)} ms, ok=${r.ok}, ${r.message.length} chars)\n${r.message}`);
  }
  bot.quit();
  setTimeout(() => process.exit(0), 500);
});
