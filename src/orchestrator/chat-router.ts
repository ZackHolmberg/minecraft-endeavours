/**
 * Chat routing middleware. Decides which bot should wake up for a given chat
 * or whisper event before any Claude call — every routing decision that can
 * be made by a regex doesn't need an LLM.
 *
 * Per ARCHITECTURE.md "Player ↔ NPC interaction":
 *  - Name mention in public chat → that bot wakes.
 *  - `/msg <bot>` (mineflayer's `whisper` event) → that bot wakes.
 *  - `@all` → every bot wakes.
 *  - Name matching also accepts the "base" name with a trailing AI/Bot/NPC
 *    suffix stripped (`Steve_AI` answers to "steve") plus any `aliases:` from
 *    config/bots.yml (`Steve_v2` answers to "steve") — players address NPCs
 *    the way they'd address a friend, not by their full username.
 *  - Conversation continuity: if a bot recently asked a player a question
 *    (~45s window) and the same player chats again, route to that bot even
 *    without a name mention. Avoids the awkward "Steve, small" requirement.
 *  - Follow-up: for a shorter window after the bot says anything to a player,
 *    that player's next un-named chat also routes ("thanks!", "now make
 *    planks"). The agent is told the bot wasn't named and may stay silent if
 *    the chat clearly wasn't meant for it.
 *
 * Phase 3 only computes and logs routing decisions; the agent layer in
 * phase 4 picks them up and dispatches into per-bot Claude sessions.
 */

// 45s rather than 30s: typing an answer in Minecraft chat (open chat, type,
// maybe re-read the question) regularly takes longer than 30s.
const QUESTION_TTL_MS = 45 * 1000;
// Window after any bot reply in which the same player's un-named chat still
// routes back. Was 20s; the 2026-10-10 live test showed players replying to
// the bot ~30–60s later ("I don't see the furnace", "are you stuck?") and being
// ignored. Still the most false-positive-prone path, so bounded.
const FOLLOW_UP_TTL_MS = 60 * 1000;
const ADDRESSED_TTL_MS = 5 * 60 * 1000;
// Cost bound (review M2): max routed UN-NAMED chats (continuation / follow-up / job-requester) per player per bot per minute.
export const UNNAMED_CAP_PER_MIN = 6;
const UNNAMED_WINDOW_MS = 60 * 1000;
// Loop bound (review L2): after this many consecutive follow-up routes, a bot reply no longer renews the window.
export const MAX_FOLLOWUP_CHAIN = 3;

interface AddressedEntry {
  player: string;
  at: number;
}

interface QuestionEntry {
  at: number;
}

const lastAddressed = new Map<string, AddressedEntry>();
const recentQuestions = new Map<string, QuestionEntry>();
const recentReplies = new Map<string, QuestionEntry>();
/** Consecutive follow-up-routed chats per bot|player (reset by any other route). */
const followUpChain = new Map<string, number>();
/** Timestamps of routed un-named chats per bot|player (sliding window for the cap). */
const unnamedRoutes = new Map<string, number[]>();

function questionKey(bot: string, player: string): string {
  return `${bot}|${player}`;
}

export type ChatChannel = "chat" | "whisper";

export interface ChatEvent {
  channel: ChatChannel;
  sender: string;
  message: string;
}

export type RouteReason =
  | "name-mention"
  | "all-mention"
  | "whisper"
  | "continuation"
  | "follow-up"
  | "job-requester";

export interface RouteMatch {
  channel: ChatChannel;
  reason: RouteReason;
}

/**
 * Decide whether `botUsername` should handle `event`. Returns the channel
 * the bot should reply on plus the reason it was selected, or `null` when
 * the chat isn't directed at this bot.
 *
 * Also notes the player as this bot's most-recent conversation partner on
 * match — so a subsequent `say(?)` from this bot knows whose
 * conversation-continuity flag to flip.
 */
export function isAddressed(
  botUsername: string,
  allBots: readonly string[],
  event: ChatEvent,
): RouteMatch | null {
  if (event.sender === botUsername) return null;

  const raw = computeMatch(botUsername, allBots, event);
  const match = raw && applyChainAndCap(botUsername, event, raw);
  if (match) {
    noteBotAddressed(botUsername, event.sender);
  }
  return match;
}

/**
 * Route this chat WITHOUT side effects (no cap accounting, no chain bookkeeping, no partner note): which route would
 * apply. Used by the stop pre-empt, which must know whether a "stop" arrived via the job-requester route.
 */
export function peekRoute(botUsername: string, allBots: readonly string[], event: ChatEvent): RouteMatch | null {
  return computeMatch(botUsername, allBots, event);
}

/** True when the route is one of the un-named ones (the bot wasn't addressed by name, whisper or @all). */
function isUnnamedRoute(reason: RouteReason): boolean {
  return reason === "continuation" || reason === "follow-up" || reason === "job-requester";
}

/**
 * Side effects of a computed route: follow-up chain counting (L2) and the per-player cap on un-named routes (M2).
 * A bare stop command through a non-job route is never capped (stop must always work).
 */
function applyChainAndCap(botUsername: string, event: ChatEvent, match: RouteMatch): RouteMatch | null {
  const key = questionKey(botUsername, event.sender);
  if (match.reason === "follow-up") followUpChain.set(key, (followUpChain.get(key) ?? 0) + 1);
  else followUpChain.delete(key);
  if (!isUnnamedRoute(match.reason)) return match;
  const now = Date.now();
  const recent = (unnamedRoutes.get(key) ?? []).filter((t) => now - t < UNNAMED_WINDOW_MS);
  if (recent.length >= UNNAMED_CAP_PER_MIN && !(match.reason !== "job-requester" && isStopCommand(botUsername, event.message))) {
    unnamedRoutes.set(key, recent);
    console.warn(`[${botUsername}] un-named chat cap (${UNNAMED_CAP_PER_MIN}/min) reached for ${event.sender}; not routing`);
    return null;
  }
  recent.push(now);
  unnamedRoutes.set(key, recent);
  return match;
}

function computeMatch(
  botUsername: string,
  allBots: readonly string[],
  event: ChatEvent,
): RouteMatch | null {
  // Whisper events are routed by mineflayer to the addressed bot, so the
  // fact that this bot's handler fired *is* the routing decision.
  if (event.channel === "whisper") {
    return { channel: "whisper", reason: "whisper" };
  }

  const text = event.message;

  if (/\B@all\b/i.test(text)) {
    return { channel: "chat", reason: "all-mention" };
  }

  if (mentionsName(text, botUsername)) {
    return { channel: "chat", reason: "name-mention" };
  }

  // If a different bot is named, don't fall through to continuation — the
  // chat is directed at the other bot.
  for (const other of allBots) {
    if (other === botUsername) continue;
    if (mentionsName(text, other)) return null;
  }

  if (hasRecentQuestion(botUsername, event.sender)) {
    return { channel: "chat", reason: "continuation" };
  }

  if (hasRecentReply(botUsername, event.sender)) {
    return { channel: "chat", reason: "follow-up" };
  }

  // While the bot is running a job for this player, they're working together:
  // their un-named chat is for the bot.
  if (jobRequesterProbes.get(botUsername)?.() === event.sender) {
    return { channel: "chat", reason: "job-requester" };
  }

  return null;
}

/** Per bot: who the running job was requested by (null if none). Set by src/jobs/wire.ts. */
const jobRequesterProbes = new Map<string, () => string | null>();

export function registerJobRequesterProbe(botUsername: string, probe: (() => string | null) | null): void {
  if (probe) jobRequesterProbes.set(botUsername, probe);
  else jobRequesterProbes.delete(botUsername);
}

/** Configured aliases (config/bots.yml `aliases:`), by bot username. */
const configuredAliases = new Map<string, string[]>();

/** Set a bot's configured aliases (called by loadConfig). Replaces any previous set. */
export function registerBotAliases(botUsername: string, aliases: readonly string[]): void {
  configuredAliases.set(botUsername, [...aliases]);
}

/**
 * Names a player might use for this bot: the full username, the base name
 * when it ends in an AI/Bot/NPC suffix (`Steve_AI` → `Steve`; the base must be
 * ≥3 chars so `AI_Bot`-style names don't collapse to noise), and any aliases
 * configured in bots.yml (`Steve_v2` + `aliases: [steve]`). Also used for the
 * "another bot is named → not for me" check, so aliases apply there too.
 */
export function nameAliases(botUsername: string): string[] {
  const aliases = [botUsername];
  const humans = onlineHumanNames(botUsername);
  const add = (a: string): void => {
    const lower = a.toLowerCase();
    if (aliases.some((x) => x.toLowerCase() === lower)) return;
    // A human who is literally named "Steve" must not have their name read as
    // addressing the bot (the full username is never dropped).
    if (humans.has(lower)) return;
    aliases.push(a);
  };
  const base = derivedBaseName(botUsername);
  if (base) add(base);
  for (const extra of configuredAliases.get(botUsername) ?? []) add(extra);
  return aliases;
}

/** `Steve_AI` -> `Steve`; null when there is no AI/Bot/NPC suffix or the base would be < 3 chars. */
export function derivedBaseName(botUsername: string): string | null {
  const base = botUsername.replace(/[_-]?(?:ai|bot|npc)$/i, "");
  return base !== botUsername && base.length >= 3 ? base : null;
}

/**
 * Per-bot callback returning the usernames currently online (mineflayer's
 * `bot.players` keys), registered by `attachBotEventHooks`. Used only to keep
 * a derived/configured alias from claiming a human player's own name.
 */
const onlinePlayers = new Map<string, () => Iterable<string>>();

export function registerOnlinePlayers(botUsername: string, getNames: () => Iterable<string>): void {
  onlinePlayers.set(botUsername, getNames);
}

/** Lower-cased usernames online that are not configured bots. */
function onlineHumanNames(botUsername: string): Set<string> {
  const out = new Set<string>();
  const get = onlinePlayers.get(botUsername);
  if (!get) return out;
  const bots = new Set([...configuredAliases.keys()].map((b) => b.toLowerCase()));
  try {
    for (const n of get()) {
      const lower = n.toLowerCase();
      if (!bots.has(lower)) out.add(lower);
    }
  } catch {
    // best-effort
  }
  return out;
}

function mentionsName(text: string, botUsername: string): boolean {
  // Word-boundary match, case-insensitive. Username characters are
  // restricted to `[A-Za-z0-9_]` (see config.ts), so word boundaries
  // behave intuitively against punctuation, spaces, and quotes.
  return nameAliases(botUsername).some((name) =>
    new RegExp(`\\b${escapeRegex(name)}\\b`, "i").test(text),
  );
}

/**
 * Is this chat a bare "stop what you're doing" command? Stricter than the
 * event-hooks side-channel regex (which matches "wait" anywhere): the bot's
 * names and punctuation are stripped, then the message must *start* with a
 * stop word and be short. "wait"/"hold on" only count on their own, since
 * "wait, also grab coal" is an addition, not a stop. "steve stop", "nvm",
 * "stop and come here" qualify; "wait for me" and "don't stop mining" don't.
 * Used to interrupt the agent's in-flight turn, so false positives cost a
 * task — keep it tight.
 */
export function isStopCommand(botUsername: string, text: string): boolean {
  let t = text.toLowerCase();
  for (const name of nameAliases(botUsername)) {
    t = t.replace(new RegExp(`\\b${escapeRegex(name.toLowerCase())}\\b`, "g"), " ");
  }
  t = t.replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.length === 0 || t.split(" ").length > 5) return false;
  if (/^(?:wait|hold on|hold up)(?: up| a sec| a second| a minute)?$/.test(t)) return true;
  return /^(?:stop|halt|cancel|nvm|never ?mind|forget it|abort)\b/.test(t);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function noteBotAddressed(botUsername: string, playerName: string): void {
  lastAddressed.set(botUsername, { player: playerName, at: Date.now() });
}

/**
 * Who most recently addressed this bot, if anyone within the address-TTL?
 * Used by the say/whisper question hook in `runSkill` to attribute a
 * public-chat question to a specific player — for whispers the target is
 * known from the skill params, but `say` is unaddressed by itself.
 */
export function getCurrentConversationPartner(botUsername: string): string | null {
  const entry = lastAddressed.get(botUsername);
  if (!entry) return null;
  if (Date.now() - entry.at > ADDRESSED_TTL_MS) {
    lastAddressed.delete(botUsername);
    return null;
  }
  return entry.player;
}

export function noteBotQuestionedPlayer(botUsername: string, playerName: string): void {
  recentQuestions.set(questionKey(botUsername, playerName), { at: Date.now() });
}

export function hasRecentQuestion(botUsername: string, playerName: string): boolean {
  const entry = recentQuestions.get(questionKey(botUsername, playerName));
  if (!entry) return false;
  if (Date.now() - entry.at > QUESTION_TTL_MS) {
    recentQuestions.delete(questionKey(botUsername, playerName));
    return false;
  }
  return true;
}

/** Record that the bot just said something to `playerName` (opens the follow-up window). */
export function noteBotRepliedTo(botUsername: string, playerName: string): void {
  const key = questionKey(botUsername, playerName);
  // L2: an exchange that has run on follow-ups alone for more than MAX_FOLLOWUP_CHAIN turns stops renewing the
  // window (it expires 60 s after its last renewal), so an auto-replying player/bot can't sustain a loop.
  if ((followUpChain.get(key) ?? 0) > MAX_FOLLOWUP_CHAIN && hasRecentReply(botUsername, playerName)) return;
  recentReplies.set(key, { at: Date.now() });
}

/** Epoch ms of the last exchange with any player: they addressed the bot, or it spoke to them. 0 when there was none lately. */
export function lastExchangeAt(botUsername: string): number {
  let at = lastAddressed.get(botUsername)?.at ?? 0;
  const prefix = questionKey(botUsername, "");
  for (const [key, r] of recentReplies) if (key.startsWith(prefix)) at = Math.max(at, r.at);
  return at;
}

export function hasRecentReply(botUsername: string, playerName: string): boolean {
  const entry = recentReplies.get(questionKey(botUsername, playerName));
  if (!entry) return false;
  if (Date.now() - entry.at > FOLLOW_UP_TTL_MS) {
    recentReplies.delete(questionKey(botUsername, playerName));
    return false;
  }
  return true;
}

/** Wipe all routing state. For tests. */
export function resetChatRouter(): void {
  lastAddressed.clear();
  recentQuestions.clear();
  recentReplies.clear();
  followUpChain.clear();
  unnamedRoutes.clear();
  configuredAliases.clear();
  onlinePlayers.clear();
  jobRequesterProbes.clear();
}
