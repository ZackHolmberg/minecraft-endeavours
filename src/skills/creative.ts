/**
 * Creative-mode inventory: `getItems` (the skill) and `creativeGive` (the
 * helper other skills use to auto-supply blocks / items in creative).
 *
 * Mechanism: `bot.creative.setInventorySlot(slot, item)` sends
 * `set_creative_slot`, which a creative-mode server honours for any item.
 * Gotchas from mineflayer 4.x `lib/plugins/creative.js` on a 1.21.3+ server
 * (feature `noAckOnCreateSetSlotPacket`):
 *  - The server sends NO ack. mineflayer writes the slot locally right away
 *    and, if `waitTimeout > 0`, watches `updateSlot:<n>` for a "rejection" —
 *    but that check compares `newItem.itemId`, which prismarine-item doesn't
 *    have (and throws on a null newItem), so it can never detect one. We pass
 *    `waitTimeout = 0` (no buggy listener) and pace ourselves instead.
 *  - Consequence: a set in survival would leave phantom local items the server
 *    never gave us. So every call is gated on the LIVE game mode.
 *  - Calling it twice on the same slot before the first settles throws — and
 *    with `waitTimeout = 0` the slot never "settles" (its in-flight flag is
 *    never cleared), so `writeSlot` sends the packet itself on these servers.
 *    We still set slots strictly one at a time.
 *  - Slot numbers are player-inventory window slots: 9–35 main, 36–44 hotbar
 *    (0–8 are crafting/armor, 45 off-hand is out of the allowed 0–44 range).
 */

import type { Bot } from "mineflayer";
import prismarineItem, { type Item } from "prismarine-item";
import { currentGameMode, isCreative } from "./game-mode.js";
import { resolveItem } from "./item-naming.js";
import type { SkillResult } from "./types.js";

const HOTBAR_SLOTS = [36, 37, 38, 39, 40, 41, 42, 43, 44];
const MAIN_SLOTS = Array.from({ length: 27 }, (_, i) => 9 + i);
/** Hotbar first — that's where a creative builder keeps their palette. */
const FILL_ORDER = [...HOTBAR_SLOTS, ...MAIN_SLOTS];
/** Pause between slot writes; keeps us well under Paper's packet limiter. */
const SLOT_WRITE_GAP_MS = 60;
export const GET_ITEMS_MAX_TYPES = 36;

/**
 * Operator / technical items the creative inventory can produce but that nobody should be handed
 * (review M5: `getItems` / `deliverTo` would otherwise give a survival player a command block).
 * Refused by `getItems`, `creativeGive` (every auto-supply path) and the hand-over.
 */
const OPERATOR_ITEM_EXACT: ReadonlySet<string> = new Set([
  "command_block", "chain_command_block", "repeating_command_block", "command_block_minecart",
  "structure_block", "structure_void", "jigsaw", "test_block", "test_instance_block",
  "barrier", "light", "bedrock", "debug_stick", "knowledge_book", "end_portal_frame",
  "spawner", "trial_spawner", "reinforced_deepslate", "allow", "deny", "border_block",
  // Griefing tools a friend could ask a creative bot for (lead addition to M5).
  "tnt", "tnt_minecart", "lava_bucket", "end_crystal", "respawn_anchor", "wither_skeleton_skull",
]);

/** True for operator/technical items that must never be taken from the creative inventory. */
export function isOperatorItem(name: string): boolean {
  return OPERATOR_ITEM_EXACT.has(name) || /_spawn_egg$/.test(name) || /^(command_block|structure_)/.test(name);
}

type ItemCtor = typeof Item;
type ItemLoader = (registry: object) => ItemCtor;
// CJS `module.exports = loader` under NodeNext: at runtime the default import
// IS the loader, while the .d.ts types it as a namespace with `.default`.
// Accept either shape.
const loadItem = ((prismarineItem as unknown as { default?: ItemLoader }).default ??
  prismarineItem) as unknown as ItemLoader;
const ctorCache = new WeakMap<object, ItemCtor>();

function itemCtor(bot: Bot): ItemCtor {
  let ctor = ctorCache.get(bot.registry);
  if (!ctor) {
    ctor = loadItem(bot.registry);
    ctorCache.set(bot.registry, ctor);
  }
  return ctor;
}

/** Build the prismarine-item for a creative slot write. Exported for the offline sanity test. */
export function makeCreativeItem(bot: Bot, itemId: number, count: number): Item {
  const Ctor = itemCtor(bot);
  return new Ctor(itemId, count);
}

function stackSizeOf(bot: Bot, itemId: number): number {
  return bot.registry.items[itemId]?.stackSize ?? 64;
}

/** A stack we can safely rewrite with a bigger count (no enchants/damage/custom data to lose). */
function isPlainStack(item: Item): boolean {
  const comps = (item as Item & { components?: unknown[] }).components;
  return !item.nbt && (!comps || comps.length === 0);
}

type CreativeSlotBot = Bot & {
  _client: { write(name: string, params: object): void };
  _setSlot(slot: number, item: Item | null): void;
};

/**
 * Write one creative slot. On no-ack servers (1.21.3+) we send the packet and
 * mirror the slot locally ourselves instead of calling
 * `bot.creative.setInventorySlot(slot, item, 0)`: in mineflayer 4.39 that
 * `waitTimeout = 0` path sets its private per-slot "in flight" flag and returns
 * without ever clearing it, so the SECOND write to any slot in a connection
 * throws "Setting slot N cancelled due to calling ... again" (seen live:
 * getItems failing on white_concrete into slot 19). Older servers ack the
 * write, and mineflayer's awaited path clears its flag correctly.
 */
async function writeSlot(bot: Bot, slot: number, item: Item): Promise<void> {
  if (slot < 0 || slot > 44) throw new Error(`creative slot ${slot} out of range 0-44`);
  if (bot.supportFeature("noAckOnCreateSetSlotPacket")) {
    const b = bot as CreativeSlotBot;
    const ItemClass = itemCtor(bot) as ItemCtor & { toNotch(item: Item | null): object };
    b._client.write("set_creative_slot", { slot, item: ItemClass.toNotch(item) });
    b._setSlot(slot, item);
  } else {
    await bot.creative.setInventorySlot(slot, item);
  }
  await new Promise((r) => setTimeout(r, SLOT_WRITE_GAP_MS));
}

export interface CreativeGiveResult {
  /** Items added by this call. */
  added: number;
  /** Count held after the call. */
  have: number;
  /** True if we ran out of free slots before reaching `want`. */
  full: boolean;
}

/**
 * Top the inventory up to at least `want` of `itemId` from the creative
 * inventory: grow existing plain stacks first, then fill empty slots hotbar
 * first. Never overwrites an occupied slot. Caller must have checked
 * `isCreative(bot)` — this re-checks and throws as a backstop.
 */
export async function creativeGive(bot: Bot, itemId: number, want: number): Promise<CreativeGiveResult> {
  if (!isCreative(bot)) throw new Error(`not in creative mode (${currentGameMode(bot)})`);
  const itemName = bot.registry.items[itemId]?.name;
  if (itemName && isOperatorItem(itemName)) throw new Error(`${itemName} is an operator/technical item; I don't hand those out`);
  const stackSize = stackSizeOf(bot, itemId);
  const before = bot.inventory.count(itemId, null);
  let need = want - before;
  if (need <= 0) return { added: 0, have: before, full: false };

  if (stackSize > 1) {
    for (const slot of FILL_ORDER) {
      if (need <= 0) break;
      const cur = bot.inventory.slots[slot];
      if (!cur || cur.type !== itemId || cur.count >= stackSize || !isPlainStack(cur)) continue;
      const add = Math.min(need, stackSize - cur.count);
      await writeSlot(bot, slot, makeCreativeItem(bot, itemId, cur.count + add));
      need -= add;
    }
  }
  for (const slot of FILL_ORDER) {
    if (need <= 0) break;
    if (bot.inventory.slots[slot]) continue;
    const n = Math.min(need, stackSize);
    await writeSlot(bot, slot, makeCreativeItem(bot, itemId, n));
    need -= n;
  }

  const have = bot.inventory.count(itemId, null);
  return { added: have - before, have, full: need > 0 };
}

export interface GetItemsParams {
  items: Array<{ name: string; count?: number }>;
}

/**
 * Creative-only: make sure the inventory holds at least `count` of each item
 * (default one full stack), taken from the creative inventory instantly — how
 * a creative player grabs building materials. Top-up semantics make repeat
 * calls harmless. Partial when the inventory fills up: ok:false with
 * state.got / state.missing so the agent can make room and retry.
 */
export async function getItems(bot: Bot, { items }: GetItemsParams): Promise<SkillResult> {
  if (!isCreative(bot)) {
    return {
      ok: false,
      message: `getItems only works in creative mode — you're in ${currentGameMode(bot)}. Gather, craft, or take it from a chest instead.`,
      state: { gameMode: currentGameMode(bot) },
    };
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, message: "items must be a non-empty array" };
  }
  if (items.length > GET_ITEMS_MAX_TYPES) {
    return { ok: false, message: `at most ${GET_ITEMS_MAX_TYPES} item types per call (that's every slot)` };
  }

  // Resolve everything first so a typo fails before any slot is touched.
  type Resolved = { name: string; id: number; want: number };
  const resolved: Resolved[] = [];
  for (let i = 0; i < items.length; i++) {
    const entry = items[i]!;
    const r = resolveItem(bot, entry.name);
    if (!r.ok) return { ok: false, message: `items[${i}] ${r.message}` };
    if (r.normalized === "air") return { ok: false, message: `items[${i}] "air" isn't an item` };
    if (isOperatorItem(r.normalized)) return { ok: false, message: `items[${i}] ${r.normalized} is an operator/technical item; I don't take or hand out those` };
    const want = entry.count ?? stackSizeOf(bot, r.data.id);
    if (want < 1) return { ok: false, message: `items[${i}] count must be >= 1, got ${want}` };
    resolved.push({ name: r.normalized, id: r.data.id, want });
  }

  const got: Array<{ item: string; added: number; have: number }> = [];
  const missing: Array<{ item: string; short: number }> = [];
  for (const r of resolved) {
    if (!isCreative(bot)) {
      return {
        ok: false,
        message: `game mode changed to ${currentGameMode(bot)} mid-call; stopped`,
        state: { got, gameMode: currentGameMode(bot) },
      };
    }
    try {
      const res = await creativeGive(bot, r.id, r.want);
      got.push({ item: r.name, added: res.added, have: res.have });
      if (res.full) missing.push({ item: r.name, short: r.want - res.have });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, message: `getItems failed on ${r.name}: ${message}`, state: { got } };
    }
  }

  const summary = got.map((g) => `${g.item} x${g.have}`).join(", ");
  if (missing.length > 0) {
    return {
      ok: false,
      message: `inventory full — now holding ${summary}; still short ${missing
        .map((m) => `${m.short} ${m.item}`)
        .join(", ")}. Drop or deposit things you don't need, then call getItems again.`,
      state: { got, missing },
    };
  }
  return { ok: true, message: `got ${summary}`, state: { got } };
}
