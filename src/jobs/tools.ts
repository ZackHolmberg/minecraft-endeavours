/**
 * The `achieve` / `cancelJob` skills (registered in skills/registry.ts), and
 * the pure policy for which Haiku tool calls auto-cancel a running job.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { defaultPlanks } from "../build/materials.js";
import { isReplaceable } from "../build/site.js";
import { compileStructure, normalizeDesign, structureTooBig } from "../build/structure.js";
import { getCurrentConversationPartner } from "../orchestrator/chat-router.js";
import { isGoalTag, knownTagNames, tagMembers } from "../planner/knowledge/tags.js";
import type { Goal } from "../planner/types.js";
import { resolveItem } from "../skills/item-naming.js";
import type { SkillResult } from "../skills/types.js";
import { isOperatorItem } from "../skills/creative.js";
import { isCreative } from "../skills/game-mode.js";
import { followPlayer as followPlayerBlocking } from "../skills/movement.js";
import { FIND_ACTIONS, FIND_MAX_COUNT, mineRefusal, resolveFindTarget } from "./find.js";
import { FOLLOW_DEFAULT_DIST, FOLLOW_MAX_DIST } from "./follow.js";
import { holdsDoor, pickShelterWall } from "./night.js";
import { goalsText, jobLabel } from "./describe.js";
import { findPlayer } from "./steps/deliver.js";
import { inventoryTotals } from "./world-view.js";
import { ledgerFor } from "./ledger.js";
import { getJobRunner } from "./registry.js";
import { getRole } from "../role/registry.js";
import type { AchieveResult, BuildSpec, FindAction } from "./types.js";

/** Tools that never disturb a running job: reads, talk, notes, job control. Everything else is a new instruction. */
export const JOB_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "say",
  "whisper",
  "observeSurroundings",
  "checkInventory",
  "remember",
  "setTaskQueue",
  "advanceTaskQueue",
  "achieve",
  "build",
  "pixelArt",
  "surviveNight",
  "find",
  "inspect",
  "planRoute",
  "cancelJob",
  "setRole",
  "doAfter",
]);

/** True when calling `tool` should cancel the running job first (and tell the model so). */
export function shouldCancelJobFor(tool: string, jobRunning: boolean): boolean {
  return jobRunning && !JOB_EXEMPT_TOOLS.has(tool);
}

/** Hand-over size limits per goal item: 2 stacks of a stackable (128 of a 64-stack), 4 of an unstackable. */
export const DELIVER_MAX_STACKS = 2;
export const DELIVER_MAX_UNSTACKABLE = 4;

export function deliverCap(stackSize: number): number {
  return stackSize <= 1 ? DELIVER_MAX_UNSTACKABLE : DELIVER_MAX_STACKS * stackSize;
}

export interface AchieveParams {
  goals: Array<{ item: string; count: number }>;
  /** Hand the goal items to this player once they're in hand ("give me / get me X"). */
  deliverTo?: string;
}

/** Validate names (with did-you-mean), merge duplicates, start the job, return at once. */
export async function achieve(bot: Bot, { goals, deliverTo }: AchieveParams): Promise<SkillResult> {
  const runner = getJobRunner(bot.username);
  if (!runner) return { ok: false, message: "the job runner isn't available right now" };
  if (isCreative(bot) && !deliverTo) {
    return { ok: false, message: "creative mode: don't gather or craft — take what you need with getItems (or pass deliverTo to hand items to a player)", state: { ok: false, jobId: null } };
  }
  let recipient: string | null = null;
  if (deliverTo) {
    recipient = findPlayer(bot, deliverTo);
    if (!recipient) {
      const msg = `can't hand things to "${deliverTo}": no player by that name is in sight. Ask them to come closer, or omit deliverTo.`;
      return { ok: false, message: msg, state: { ok: false, jobId: null, message: msg } satisfies AchieveResult };
    }
  }
  const merged = new Map<string, number>();
  const errors: string[] = [];
  const stackSizes = new Map<string, number>();
  for (const g of goals) {
    if (isGoalTag(g.item)) {
      const tag = g.item.trim().toLowerCase();
      if (!tagMembers(tag)) {
        errors.push(`goals item "${g.item}" is not a known item tag (known: ${knownTagNames().join(", ")})`);
        continue;
      }
      stackSizes.set(tag, 64);
      merged.set(tag, (merged.get(tag) ?? 0) + Math.max(1, Math.floor(g.count)));
      continue;
    }
    const r = resolveItem(bot, g.item);
    if (!r.ok) {
      errors.push(`goals item ${r.message}`);
      continue;
    }
    if (recipient && isOperatorItem(r.normalized)) {
      errors.push(`${r.normalized} is an operator/technical item; I don't hand those out`);
      continue;
    }
    stackSizes.set(r.normalized, bot.registry.items[r.data.id]?.stackSize ?? 64);
    merged.set(r.normalized, (merged.get(r.normalized) ?? 0) + Math.max(1, Math.floor(g.count)));
  }
  // A hand-over is capped per item (abuse / runaway gathers): clamp and tell the model.
  const capNotes: string[] = [];
  if (recipient) {
    for (const [item, n] of merged) {
      const cap = deliverCap(stackSizes.get(item) ?? 64);
      if (n > cap) {
        merged.set(item, cap);
        capNotes.push(`${item} ${n} -> ${cap}`);
      }
    }
  }
  if (errors.length > 0) {
    const res: AchieveResult = { ok: false, jobId: null, message: errors.join("; ") };
    return { ok: false, message: res.message, state: res };
  }
  const list: Goal[] = [...merged.entries()].map(([item, count]) => ({ item, count }));
  const refusal = ledgerFor(bot.username).refusal(list);
  if (refusal) {
    console.log(`[${bot.username}] achieve refused by the failure ledger: ${goalsText(list)}`);
    return { ok: false, message: refusal, state: { ok: false, jobId: null, message: refusal } satisfies AchieveResult };
  }
  const res = await runner.start(list, getCurrentConversationPartner(bot.username) ?? null, { deliverTo: recipient });
  return {
    ok: res.ok,
    message: res.ok
      ? `job started: ${goalsText(list)}${recipient ? ` → give to ${recipient}` : ""}${capNotes.length > 0 ? ` (capped at 2 stacks / 4 unstackable per hand-over: ${capNotes.join(", ")}; tell the player)` : ""}. Plan: ${res.message}. It runs in the background; reply briefly and end your turn — you'll get a [job finished]/[job failed] message.`
      : res.message,
    state: res,
  };
}

export interface BuildParams {
  blueprint: "house" | "portal" | "farm" | "pixelart" | "structure";
  params?: Record<string, unknown>;
  at?: "here" | { x: number; y: number; z: number };
}

/**
 * Start a build job. "here" = beside the requesting player (else the bot). The
 * site, materials gap and oriented blueprint are worked out by the runner's
 * builder; this resolves the anchor, fills the one inventory-dependent default
 * (which planks), and returns at once like `achieve`.
 */
export async function build(bot: Bot, { blueprint, params, at }: BuildParams): Promise<SkillResult> {
  const runner = getJobRunner(bot.username);
  if (!runner) return { ok: false, message: "the job runner isn't available right now" };
  const requester = getCurrentConversationPartner(bot.username) ?? null;
  const floor = (p: { x: number; y: number; z: number }) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
  const me = floor(bot.entity.position);
  const reqEntity = requester ? bot.players[requester]?.entity : undefined;
  let anchor = me;
  if (at && at !== "here") anchor = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
  else if (reqEntity) anchor = floor(reqEntity.position);
  // A flying player / bot (creative) is "here" on the ground below, not in the air: the site search only looks a few
  // blocks below the anchor (seen live: "no suitable spot within 20 blocks (no ground)" under a flying requester).
  anchor = groundBelow(bot, anchor);
  // never cover a nearby player
  const avoid: Array<{ x: number; y: number; z: number }> = [];
  for (const [name, p] of Object.entries(bot.players)) {
    if (name === bot.username || !p.entity) continue;
    if (p.entity.position.distanceTo(bot.entity.position) <= 48) avoid.push(floor(p.entity.position));
  }
  const resolved: Record<string, unknown> = { ...(params ?? {}) };
  if (blueprint === "house" && typeof resolved.wall !== "string") resolved.wall = defaultPlanks(inventoryTotals(bot.inventory.slots));
  if (blueprint === "farm") delete resolved.water; // decided by the site
  let notes: string[] = [];
  if (blueprint === "structure") {
    // Normalise once, here: the stored design (incl. the survival flag) is what every attempt / resume compiles.
    const n = normalizeDesign(resolved.design ?? resolved, { survival: !isCreative(bot), defaultWall: defaultPlanks(inventoryTotals(bot.inventory.slots)) });
    if (!n.ok) return { ok: false, message: `bad design: ${n.reason}` };
    const big = structureTooBig(n.design, compileStructure(n.design));
    if (big) return { ok: false, message: `too big: ${big}` };
    for (const k of Object.keys(resolved)) delete resolved[k];
    resolved.design = n.design;
    notes = n.notes;
  }
  const spec: BuildSpec = { blueprint, params: resolved, anchor, avoid };
  const res = await runner.startBuild(spec, requester);
  const adjusted = notes.length > 0 ? ` Adjusted: ${notes.join("; ")} (tell the player).` : "";
  return {
    ok: res.ok,
    message: res.ok
      ? `build started: ${res.message}.${adjusted} It runs in the background; reply briefly and end your turn — you'll get a [job finished]/[job failed] message.`
      : res.message,
    state: res,
  };
}

/** The standing cell on the first solid ground at or below `p` (up to 64 down); `p` itself when none is loaded. */
export function groundBelow(bot: Bot, p: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
  for (let y = p.y - 1; y >= p.y - 64; y--) {
    const b = bot.blockAt?.(new Vec3(p.x, y, p.z));
    if (!b) return p;
    if (!isReplaceable(b.name)) return { x: p.x, y: y + 1, z: p.z };
  }
  return p;
}

export interface SurviveNightParams {
  /** false = never sleep in a bed, build a shelter even when a bed is at hand (default true: a bed at hand wins). */
  useBed?: boolean;
  /** "hut" = skip digging in and build the 3x3 hut (default: dig a pocket into the ground / hillside, the quick player way). */
  shelter?: "dig" | "hut";
}

/**
 * Start the night job: sleep if a bed is at hand, else dig a 1x2 pocket into the ground or a hillside
 * and seal it (seconds), else build a minimal hut next to the requesting player (from dirt /
 * cobblestone / planks, a door only if one is carried); get in, close up and wait for dawn.
 * Returns at once like `build`.
 */
export async function surviveNight(bot: Bot, { useBed, shelter }: SurviveNightParams = {}): Promise<SkillResult> {
  const runner = getJobRunner(bot.username);
  if (!runner) return { ok: false, message: "the job runner isn't available right now" };
  if (isCreative(bot)) return { ok: false, message: "creative mode: mobs can't hurt you, so there is nothing to survive. Just carry on." };
  const requester = getCurrentConversationPartner(bot.username) ?? null;
  const floor = (p: { x: number; y: number; z: number }) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
  const reqEntity = requester ? bot.players[requester]?.entity : undefined;
  const anchor = floor((reqEntity ?? bot.entity).position);
  const avoid: Array<{ x: number; y: number; z: number }> = [];
  for (const [name, p] of Object.entries(bot.players)) {
    if (name === bot.username || !p.entity) continue;
    if (p.entity.position.distanceTo(bot.entity.position) <= 48) avoid.push(floor(p.entity.position));
  }
  const inv = inventoryTotals(bot.inventory.slots);
  const params: Record<string, unknown> = { wall: pickShelterWall(inv), door: holdsDoor(inv), ...(useBed === false ? { useBed: false } : {}), ...(shelter === "hut" ? { shelter: "hut" } : {}) };
  const res = await runner.startBuild({ blueprint: "shelter", params, anchor, avoid, hold: "night" }, requester);
  return {
    ok: res.ok,
    message: res.ok
      ? `night job started: ${res.message}. It runs in the background (digging in or building, then waiting inside until dawn); reply briefly and end your turn — you'll get a [job finished]/[job failed] message. Don't call movement/building tools while it runs (that cancels it).`
      : res.message,
    state: res,
  };
}

export interface FollowPlayerParams {
  player: string;
  dist?: number;
}

/**
 * `followPlayer`: start the follow as a background job and return at once, so the Haiku session
 * ends and the player's chat during the follow gets its own fresh task (the follow keeps running).
 * Without a job runner (legacy backends) it falls back to the old blocking skill.
 */
export async function followPlayer(bot: Bot, { player, dist = FOLLOW_DEFAULT_DIST }: FollowPlayerParams): Promise<SkillResult> {
  if (!player) return { ok: false, message: "player name required" };
  if (dist < 1 || dist > FOLLOW_MAX_DIST) return { ok: false, message: `dist must be between 1 and ${FOLLOW_MAX_DIST}, got ${dist}` };
  const runner = getJobRunner(bot.username);
  if (!runner) return followPlayerBlocking(bot, { player, dist });
  const who = findPlayer(bot, player);
  if (!who) return { ok: false, message: `player "${player}" is not visible to the bot` };
  if (who === bot.username) return { ok: false, message: "I can't follow myself" };
  const requester = getCurrentConversationPartner(bot.username) ?? who;
  const res = await runner.startFollow({ player: who, dist }, requester);
  return {
    ok: res.ok,
    message: res.ok
      ? `now following ${who} (~${dist} blocks) as a background job. It keeps running while you chat: reply briefly with say and end your turn. It ends when they say stop, you call cancelJob/stop, or you start a movement/mining tool; if they leave or I lose them for ~45s you get a [job failed] message.`
      : res.message,
    state: res,
  };
}

export interface FindParams {
  /** What to look for: a block ("diamond_ore", "oak_log") or an ore word ("diamond", "iron"). */
  block: string;
  /** point = stand next to it and say where; mine = mine it; report = only say where it is. Default point. */
  action?: FindAction;
  /** action mine: how many to take (default 1, max 16). */
  count?: number;
}

/**
 * `find`: locate a block as a background job (known sightings, then a scan, then exploring: a staircase down for ores,
 * a spiral walk for surface blocks) and point it out / mine it / report it. Works in creative and survival. Returns at once.
 */
export async function find(bot: Bot, { block, action = "point", count = 1 }: FindParams): Promise<SkillResult> {
  const runner = getJobRunner(bot.username);
  if (!runner) return { ok: false, message: "the job runner isn't available right now" };
  if (!FIND_ACTIONS.includes(action)) return { ok: false, message: `action must be one of ${FIND_ACTIONS.join(", ")}, got "${action}"` };
  const target = resolveFindTarget(block, (b) => bot.registry.blocksByName[b] !== undefined);
  if (!target) {
    const r = resolveItem(bot, block);
    const hint = r.ok ? ` (did you mean the block for ${r.normalized}? use the block name, e.g. "${r.normalized}_ore" or a *_log)` : "";
    return { ok: false, message: `"${block}" isn't a block I know${hint}. Use a block id such as diamond_ore, iron_ore, oak_log, or an ore word like diamond.` };
  }
  if (action === "mine") {
    const refusal = mineRefusal(target);
    if (refusal) return { ok: false, message: refusal };
  }
  const requester = getCurrentConversationPartner(bot.username) ?? null;
  const n = Math.max(1, Math.min(FIND_MAX_COUNT, Math.floor(count)));
  const res = await runner.startFind({ block: target.name, blocks: target.blocks, action, count: n }, requester);
  const prep = res.ok ? runner.current?.()?.find?.prep : undefined; // test doubles may lack current()
  const first = prep ? ` First it makes a ${prep.tool} (${prep.required ? "needed to mine it" : "digging is much faster with it"}).` : "";
  return {
    ok: res.ok,
    message: res.ok
      ? `find started: ${action === "mine" ? `mine ${n} ${target.name}` : action === "point" ? `point out ${target.name} (stand next to it, don't mine it)` : `report where ${target.name} is`}.${first} It runs in the background (up to ~10 minutes: checks what's known, then explores — digging a staircase down for ores); reply briefly and end your turn — you get '[job finished]' or '[job failed]'. Don't call movement/mining tools while it runs (that cancels it).`
      : res.message,
    state: res,
  };
}

export async function cancelJob(bot: Bot): Promise<SkillResult> {
  const runner = getJobRunner(bot.username);
  const job = runner?.current();
  if (!runner || !job || job.status !== "running") return { ok: true, message: "no job is running" };
  if (job.chore) {
    getRole(bot.username)?.noteStop();
    await runner.cancel("cancelJob");
    return { ok: true, message: `stopped what you were doing on your own (${job.chore.label}); you'll stay put for 10 minutes. If they want you to stop doing things on your own altogether, call setRole({ role: "none" }).` };
  }
  await runner.cancel("cancelJob");
  return { ok: true, message: `cancelled the job (${job.kind === "achieve" ? goalsText(job.goals) : jobLabel(job)})` };
}
