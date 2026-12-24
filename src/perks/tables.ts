/**
 * Loot table surgery (pure). A perk table is the vanilla one plus a single pool: with a chance that grows with the level
 * of whoever broke the block or killed the mob, it rolls the wanted part of the same table once more, without Fortune,
 * Looting or silk touch. Everybody else has a score of 0 and so a chance of 0.
 */
import type { RoleName } from "../role/types.js";
import { APPLE_CHANCE_PER_LEVEL, DROP_CHANCE_PER_LEVEL } from "./numbers.js";

export interface LootNode {
  [key: string]: unknown;
  condition?: string;
  function?: string;
  type?: string;
  name?: string;
  conditions?: LootNode[];
  functions?: LootNode[];
  children?: LootNode[];
}
export interface LootPool extends LootNode {
  rolls: unknown;
  entries: LootNode[];
}
export interface LootTable extends LootNode {
  pools: LootPool[];
}

export interface PerkTable {
  /** Path under data/minecraft/loot_table, without .json. */
  path: string;
  role: RoleName;
  /** Items worth a second roll; the rest of the table stays vanilla. */
  items: readonly string[];
  /** Crops: only from this age on. */
  ripeAge?: number;
  perLevel?: number;
}

const ore = (name: string, item: string, deep = true): PerkTable[] =>
  [name, ...(deep ? [`deepslate_${name}`] : [])].map((n) => ({ path: `blocks/${n}`, role: "miner", items: [item] }));
const crop = (block: string, item: string, ripeAge?: number): PerkTable => ({ path: `blocks/${block}`, role: "farmer", items: [item], ...(ripeAge ? { ripeAge } : {}) });
const mob = (name: string, ...items: string[]): PerkTable => ({ path: `entities/${name}`, role: "survivalist", items });
const leaves = (name: string): PerkTable => ({ path: `blocks/${name}`, role: "survivalist", items: ["apple"], perLevel: APPLE_CHANCE_PER_LEVEL });

/** Nothing that drops itself (logs, stone, pumpkins, ancient debris): placing and breaking it would make more of it. */
export const PERK_TABLES: readonly PerkTable[] = [
  ...ore("coal_ore", "coal"),
  ...ore("copper_ore", "raw_copper"),
  ...ore("iron_ore", "raw_iron"),
  ...ore("gold_ore", "raw_gold"),
  ...ore("redstone_ore", "redstone"),
  ...ore("lapis_ore", "lapis_lazuli"),
  ...ore("diamond_ore", "diamond"),
  ...ore("emerald_ore", "emerald"),
  ...ore("nether_quartz_ore", "quartz", false),
  ...ore("nether_gold_ore", "gold_nugget", false),
  crop("wheat", "wheat", 7),
  crop("carrots", "carrot", 7),
  crop("potatoes", "potato", 7),
  crop("beetroots", "beetroot", 3),
  crop("melon", "melon_slice"),
  mob("cow", "beef", "leather"),
  mob("mooshroom", "beef", "leather"),
  mob("pig", "porkchop"),
  mob("sheep", "mutton"),
  mob("chicken", "chicken", "feather"),
  mob("rabbit", "rabbit", "rabbit_hide"),
  mob("zombie", "rotten_flesh"),
  mob("husk", "rotten_flesh"),
  mob("drowned", "rotten_flesh"),
  mob("skeleton", "bone", "arrow"),
  mob("stray", "bone", "arrow"),
  mob("spider", "string"),
  mob("cave_spider", "string"),
  mob("creeper", "gunpowder"),
  leaves("oak_leaves"),
  leaves("dark_oak_leaves"),
];

const id = (s: unknown): string => String(s ?? "").replace(/^minecraft:/, "");
const SILK_TOUCH: LootNode = {
  condition: "minecraft:match_tool",
  predicate: { predicates: { "minecraft:enchantments": [{ enchantments: "minecraft:silk_touch", levels: { min: 1 } }] } },
};

/** What Fortune adds is left out; the part of its formula that also applies without the enchantment stays. */
function plainFunction(f: LootNode): LootNode[] {
  switch (id(f.function)) {
    case "enchanted_count_increase":
      return [];
    case "apply_bonus": {
      if (id(f.formula) !== "binomial_with_bonus_count") return []; // these formulas do nothing without the enchantment
      const p = f.parameters as { extra: number; probability: number };
      return [{ function: "minecraft:set_count", count: { type: "minecraft:binomial", n: p.extra, p: p.probability }, add: true }];
    }
    default:
      return [f];
  }
}

function plainEntry(entry: LootNode, items: ReadonlySet<string>): LootNode | null {
  if (entry.children) {
    const children = entry.children.map((c) => plainEntry(c, items)).filter((c): c is LootNode => c !== null);
    return children.length > 0 ? { ...entry, children } : null;
  }
  if (id(entry.type) !== "item" || !items.has(id(entry.name))) return null;
  const { functions, conditions, ...rest } = entry;
  const fs = (functions ?? []).flatMap(plainFunction);
  const cs = (conditions ?? []).filter((c) => id(c.condition) !== "table_bonus"); // the small vanilla chance: ours replaces it
  return { ...rest, ...(cs.length > 0 ? { conditions: cs } : {}), ...(fs.length > 0 ? { functions: fs } : {}) };
}

/** The wanted part of a table as it drops with a bare tool. */
export function plainTable(vanilla: LootTable, items: readonly string[]): LootTable {
  const wanted = new Set(items);
  const pools = vanilla.pools.flatMap((pool): LootPool[] => {
    const entries = pool.entries.map((e) => plainEntry(e, wanted)).filter((e): e is LootNode => e !== null);
    return entries.length > 0 ? [{ ...pool, entries }] : [];
  });
  const { random_sequence: _shared, ...rest } = vanilla;
  return { ...rest, pools };
}

export function objective(role: RoleName): string {
  return `perk_${role}`;
}

/** The vanilla table with the perk's pool added. Throws when the table no longer has the items (a new game version). */
export function perkTable(vanilla: LootTable, perk: PerkTable): LootTable {
  const bonus = plainTable(vanilla, perk.items);
  const found = new Set<string>();
  const collect = (e: LootNode): void => {
    if (e.name) found.add(id(e.name));
    e.children?.forEach(collect);
  };
  bonus.pools.forEach((p) => p.entries.forEach(collect));
  const missing = perk.items.filter((i) => !found.has(i));
  if (missing.length > 0) throw new Error(`${perk.path}: the vanilla table has no ${missing.join(", ")}`);

  const block = perk.path.startsWith("blocks/");
  const conditions: LootNode[] = [
    {
      condition: "minecraft:random_chance",
      chance: {
        type: "minecraft:score",
        target: { type: "minecraft:context", target: block ? "this" : "attacker" },
        score: objective(perk.role),
        scale: perk.perLevel ?? DROP_CHANCE_PER_LEVEL,
      },
    },
  ];
  if (block) conditions.push({ condition: "minecraft:inverted", term: SILK_TOUCH });
  if (perk.ripeAge !== undefined)
    conditions.push({ condition: "minecraft:block_state_property", block: `minecraft:${perk.path.slice("blocks/".length)}`, properties: { age: String(perk.ripeAge) } });
  const pool: LootPool = { rolls: 1, conditions, entries: [{ type: "minecraft:loot_table", value: bonus }] };
  return { ...vanilla, pools: [...vanilla.pools, pool] };
}
