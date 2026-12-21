/**
 * Live check for long chat: joins as the configured bot (stop the orchestrator first), says a 283-character line and
 * leaves. The server log should show two whole-word lines, the first ending "...dig us a stair out."
 * Run: npx tsx --env-file=.env src/skills/__checks__/say-split.check.ts
 */
import mineflayer from "mineflayer";
import { say } from "../chat.js";

const LINE = "it's a pit, every side rises 10+ blocks. easiest way is north-east but the walls are too steep to walk, and I'm empty-handed with no pickaxe or blocks to build up with. toss me some cobblestone and a pickaxe and I can dig us a stair out. or if you can build us a way up, I'll follow.";

const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? "localhost",
  port: Number(process.env.MC_PORT ?? 25565),
  username: process.env.BOT_USERNAME ?? "Steve_AI",
  auth: "offline",
});
bot.once("spawn", async () => {
  await new Promise((r) => setTimeout(r, 1500));
  const r = await say(bot, { message: LINE });
  console.log(r.message);
  setTimeout(() => bot.quit(), 1500);
});
bot.on("kicked", (reason) => { console.error("kicked:", reason); process.exit(1); });
bot.on("end", () => process.exit(0));
