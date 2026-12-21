/**
 * Live check: does the chunk data carry sky light? Joins as the configured bot (stop the orchestrator first) and
 * prints block and sky light at its feet, straight above it at the build limit, and at each online player's feet.
 * Run: npx tsx --env-file=.env src/skills/__checks__/sky-light.check.ts
 */
import mineflayer from "mineflayer";
import { Vec3 } from "vec3";

const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? "localhost",
  port: Number(process.env.MC_PORT ?? 25565),
  username: process.env.BOT_USERNAME ?? "Steve_AI",
  auth: "offline",
});
const show = (label: string, p: Vec3): void => {
  const b = bot.blockAt(p.floored());
  console.log(`${label} ${p.floored()}: ${b ? `${b.name} light=${b.light} skyLight=${b.skyLight}` : "not loaded"}`);
};
bot.once("spawn", async () => {
  await bot.waitForChunksToLoad();
  await new Promise((r) => setTimeout(r, 1500));
  const me = bot.entity.position;
  show("bot feet", me);
  show("bot head", me.offset(0, 1, 0));
  show("above bot (y=300)", new Vec3(me.x, 300, me.z));
  for (const [name, p] of Object.entries(bot.players)) if (p.entity && name !== bot.username) show(`player ${name}`, p.entity.position);
  bot.quit();
});
bot.on("kicked", (reason) => { console.error("kicked:", reason); process.exit(1); });
bot.on("end", () => process.exit(0));
